import { beforeEach, describe, expect, it, vi } from 'vitest';

const tiles = vi.hoisted(() => ({
  securityScoreTile: vi.fn(),
  devicesProtectedTile: vi.fn(),
  patchesAppliedTile: vi.fn(),
  dashboardBackupTile: vi.fn(),
  supportTile: vi.fn(),
  actionItemsTile: vi.fn(),
  serviceTile: vi.fn(),
}));

const dbState = vi.hoisted(() => ({
  rows: [] as unknown[][],
  wheres: [] as unknown[],
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'where']) {
        chain[method] = vi.fn((arg: unknown) => {
          if (method === 'where') dbState.wheres.push(arg);
          return chain;
        });
      }
      chain.then = (resolve: (rows: unknown[]) => unknown) =>
        Promise.resolve(dbState.rows.shift() ?? []).then(resolve);
      return chain;
    }),
  },
}));

vi.mock('./securityReadModel', () => ({
  securityScoreTile: tiles.securityScoreTile,
  devicesProtectedTile: tiles.devicesProtectedTile,
}));
vi.mock('./patchReadModel', () => ({
  patchesAppliedTile: tiles.patchesAppliedTile,
}));
vi.mock('./backupReadModel', () => ({ dashboardBackupTile: tiles.dashboardBackupTile }));
vi.mock('./ticketReadModel', () => ({ supportTile: tiles.supportTile }));
vi.mock('./actionItemsReadModel', () => ({
  actionItemsTile: tiles.actionItemsTile,
}));
vi.mock('./serviceReadModel', () => ({ serviceTile: tiles.serviceTile }));

import { sql, type SQL } from 'drizzle-orm';
const ticketOwnership = sql`ownership_predicate`;
import { PgDialect } from 'drizzle-orm/pg-core';
import { awaitingYouTile, dashboardForOrg } from './dashboard';

describe('portal dashboard read model', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.wheres = [];
  });

  it('counts only reviewable proposals and invoices with balance due', async () => {
    dbState.rows.push([{ count: 2 }], [{ count: 3 }]);
    const now = new Date('2026-09-02T12:00:00Z');

    await expect(awaitingYouTile('org-1', now)).resolves.toEqual({
      status: 'ok',
      proposals: 2,
      invoices: 3,
      asOf: now.toISOString(),
    });

    expect(dbState.wheres).toHaveLength(2);
    const queries = dbState.wheres.map((where) =>
      new PgDialect().sqlToQuery(where as SQL),
    );
    for (const query of queries) {
      expect(query.sql).toMatch(/"(quotes|invoices)"\."org_id" = \$1/);
      expect(query.params).toContain('org-1');
    }
    expect(queries[1]!.sql).toContain('in ($2, $3, $4)');
    expect(queries[1]!.params).toEqual([
      'org-1',
      'sent',
      'partially_paid',
      'overdue',
      '0',
    ]);
  });

  it('counts for one person only what was sent to their address, and hands that address on', async () => {
    await dashboardForOrg('org-1', { timezone: 'UTC', now: new Date('2026-09-02T12:00:00Z') }, ticketOwnership, ' Buyer@Example.com');
    const [proposals, invoices] = dbState.wheres.map((where) => new PgDialect().sqlToQuery(where as SQL));
    expect(proposals!.params).toContain('buyer@example.com');
    expect(invoices!.params).not.toContain('buyer@example.com');
  });

  it('runs all dashboard tiles and preserves independent statuses', async () => {
    const now = new Date('2026-09-02T12:00:00Z');
    tiles.securityScoreTile.mockResolvedValue({
      status: 'stale', score: 77, band: 'good', delta30d: -2,
      capturedAt: '2026-08-31T12:00:00.000Z',
    });
    tiles.devicesProtectedTile.mockResolvedValue({
      status: 'ok', protected: 8, unprotected: 1, unknown: 1,
      total: 10, asOf: now.toISOString(),
    });
    tiles.patchesAppliedTile.mockResolvedValue({
      status: 'ok', applied: 14, devicesWithOutstandingCritical: 1,
      month: '2026-09', timezone: 'America/Denver', asOf: now.toISOString(),
    });
    tiles.dashboardBackupTile.mockResolvedValue({
      status: 'not_configured', completedAt: null, verificationType: null,
      configured: 0, total: 10, asOf: now.toISOString(),
    });
    tiles.supportTile.mockResolvedValue({
      status: 'no_data', openTickets: 0, averageFirstResponseMinutes: null,
      sampleSize: 0, month: '2026-09', timezone: 'America/Denver',
      asOf: now.toISOString(),
    });
    tiles.actionItemsTile.mockResolvedValue({
      status: 'ok', count: 2, topIssues: [], asOf: now.toISOString(),
    });
    dbState.rows.push([{ count: 1 }], [{ count: 2 }]);

    const dto = await dashboardForOrg('org-1', {
      timezone: 'America/Denver',
      now,
    }, ticketOwnership);

    expect(dto).toEqual({
      asOf: now.toISOString(),
      timezone: 'America/Denver',
      securityScore: {
        status: 'stale', score: 77, band: 'good', delta30d: -2,
        capturedAt: '2026-08-31T12:00:00.000Z',
      },
      devicesProtected: {
        status: 'ok', protected: 8, unprotected: 1, unknown: 1,
        total: 10, asOf: now.toISOString(),
      },
      patchesApplied: {
        status: 'ok', applied: 14, devicesWithOutstandingCritical: 1,
        month: '2026-09', timezone: 'America/Denver', asOf: now.toISOString(),
      },
      backup: {
        status: 'not_configured', completedAt: null, verificationType: null,
        configured: 0, total: 10, asOf: now.toISOString(),
      },
      support: {
        status: 'no_data', openTickets: 0,
        averageFirstResponseMinutes: null, sampleSize: 0,
        month: '2026-09', timezone: 'America/Denver', asOf: now.toISOString(),
      },
      actionItems: {
        status: 'ok', count: 2, topIssues: [], asOf: now.toISOString(),
      },
      awaitingYou: {
        status: 'ok', proposals: 1, invoices: 2, asOf: now.toISOString(),
      },
    });
    // enable_service off => serviceTile resolves null => the key is ABSENT, so
    // an org that never turns the flag on keeps its pre-W04 payload and ETag.
    expect('service' in dto).toBe(false);
    expect(tiles.securityScoreTile).toHaveBeenCalledWith('org-1', now);
    expect(tiles.devicesProtectedTile).toHaveBeenCalledWith('org-1', now);
    expect(tiles.patchesAppliedTile).toHaveBeenCalledWith('org-1', {
      timezone: 'America/Denver',
      now,
    });
    expect(tiles.dashboardBackupTile).toHaveBeenCalledWith('org-1', now);
    expect(tiles.supportTile).toHaveBeenCalledWith('org-1', {
      timezone: 'America/Denver',
      now,
    }, ticketOwnership);
    expect(tiles.actionItemsTile).toHaveBeenCalledWith('org-1', now);
  });
});

describe('dashboardForOrg service tile (W04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.wheres = [];
  });

  async function run(serviceResult: unknown) {
    dbState.rows.push([{ count: 0 }], [{ count: 0 }]);
    for (const tile of [
      tiles.securityScoreTile, tiles.devicesProtectedTile, tiles.patchesAppliedTile,
      tiles.dashboardBackupTile, tiles.supportTile, tiles.actionItemsTile,
    ]) tile.mockResolvedValue({ status: 'no_data' });
    tiles.serviceTile.mockResolvedValue(serviceResult);
    return dashboardForOrg('org-1', { timezone: 'UTC', now: new Date('2026-10-15T12:00:00Z') }, ticketOwnership);
  }

  it('carries the tile when the read model returns one', async () => {
    const tile = {
      status: 'ok', windowDays: 90, deliveredOnTime: 5, deliveredLate: 1, missed: 0,
      nextDue: { name: 'Monthly sign-in log review', dueAt: '2026-10-31' },
      asOf: '2026-10-15T12:00:00.000Z',
    };
    const dto = await run(tile);
    expect(dto.service).toEqual(tile);
    expect(tiles.serviceTile).toHaveBeenCalledWith('org-1', {
      timezone: 'UTC', now: new Date('2026-10-15T12:00:00Z'),
    });
  });

  it('omits the key entirely when the flag is off', async () => {
    const dto = await run(null);
    expect('service' in dto).toBe(false);
  });
});

describe('dashboardForOrg backup tile gate (#9351)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.wheres = [];
  });

  async function run(backupResult: unknown) {
    dbState.rows.push([{ count: 0 }], [{ count: 0 }]);
    for (const tile of [
      tiles.securityScoreTile, tiles.devicesProtectedTile, tiles.patchesAppliedTile,
      tiles.supportTile, tiles.actionItemsTile,
    ]) tile.mockResolvedValue({ status: 'no_data' });
    tiles.dashboardBackupTile.mockResolvedValue(backupResult);
    tiles.serviceTile.mockResolvedValue(null);
    return dashboardForOrg('org-1', { timezone: 'UTC', now: new Date('2026-10-15T12:00:00Z') }, ticketOwnership);
  }

  it('omits the key entirely when Backups is off (tile resolves null)', async () => {
    const dto = await run(null);
    expect('backup' in dto).toBe(false);
  });

  it('carries the tile unchanged when Backups is on', async () => {
    const tile = { status: 'not_configured', completedAt: null, verificationType: null, configured: 0, total: 3, asOf: '2026-10-15T12:00:00.000Z' };
    const dto = await run(tile);
    expect(dto.backup).toEqual(tile);
    // ETag hashes JSON.stringify (order-sensitive): backup keeps its slot.
    expect(Object.keys(dto).indexOf('backup')).toBe(Object.keys(dto).indexOf('patchesApplied') + 1);
  });
});
