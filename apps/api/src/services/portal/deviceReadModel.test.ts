import { beforeEach, describe, expect, it, vi } from 'vitest';

// #12726: every integration behind these fixtures' agent rows is connected.
// The disconnected case runs on real Postgres in
// edrCoverageDisconnectedIntegration.integration.test.ts.
vi.mock('../securityIntegrationDisconnect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../securityIntegrationDisconnect')>()),
  activeIntegrationIds: vi.fn(async (_vendor: string, ids: readonly string[]) => new Set(ids)),
  activeIntegrationIdsByVendor: vi.fn(async (ids: { sentinelone?: readonly string[]; huntress?: readonly string[] }) => ({
    sentinelone: new Set(ids.sentinelone ?? []),
    huntress: new Set(ids.huntress ?? []),
  })),
  activeIntegrationIdsOfReadableAgents: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
  activeAgentIntegrationIdsForOrg: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
}));
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  rows: [] as unknown[][],
  selections: [] as Record<string, unknown>[],
  leftJoins: [] as unknown[][],
  wheres: [] as unknown[],
  orderBys: [] as unknown[][],
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn((selection: Record<string, unknown>) => {
      state.selections.push(selection);
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'leftJoin', 'where', 'orderBy', 'limit', 'offset']) {
        chain[method] = vi.fn((...args: unknown[]) => {
          if (method === 'leftJoin') state.leftJoins.push(args);
          if (method === 'where') state.wheres.push(args[0]);
          if (method === 'orderBy') state.orderBys.push(args);
          return chain;
        });
      }
      chain.then = (resolve: (rows: unknown[]) => unknown) =>
        Promise.resolve(state.rows.shift() ?? []).then(resolve);
      return chain;
    }),
  },
}));

const edrFlag = vi.hoisted(() => ({ on: false }));
vi.mock('./edrVisibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./edrVisibility')>();
  return { ...actual, isEdrVisibilityEnabled: vi.fn(async () => edrFlag.on) };
});

import {
  devicesCsvForOrg,
  enrichedDevicesForOrg,
} from './deviceReadModel';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

describe('deviceReadModel', () => {
  beforeEach(() => {
    edrFlag.on = false;
    state.rows.length = 0;
    state.selections.length = 0;
    state.leftJoins.length = 0;
    state.wheres.length = 0;
    state.orderBys.length = 0;
  });

  it('labels an open seed independently of lastBackupAt', async () => {
    state.rows.push([{ count: 1 }], [{ id: 'd-1', hostname: 'Laptop', seeding: true, lastBackupAt: null }]);
    const result = await enrichedDevicesForOrg(ORG_ID, { page: 1, limit: 50, timezone: 'America/Denver' });
    expect(result.data[0]).toMatchObject({ seeding: true, lastBackupAt: null });
  });

  it('formats raw-SQL timestamps that postgres-js returns as strings', async () => {
    // `lastPatchAt` / `lastBackupAt` are raw `sql` subqueries, and Drizzle only
    // maps typed columns to Date — the driver hands these back as strings.
    // Found by the portal QA walk (#4562): every /portal/devices request 500ed
    // with `RangeError: Invalid time value`.
    state.rows.push(
      [{ count: 1 }],
      [{
        id: 'd-1',
        hostname: 'Laptop',
        displayName: null,
        osType: 'windows',
        osVersion: '11',
        status: 'online',
        lastSeenAt: new Date('2026-09-02T11:00:00Z'),
        lastPatchAt: '2026-09-01 00:00:00+00',
        realTimeProtection: null,
        provider: null,
        avProducts: null,
        securityUpdatedAt: null,
        hasS1Agent: false,
        hasHuntressAgent: false,
        encryption: null,
        lastBackupAt: '2026-09-02T08:00:00.000Z',
        warrantyEndsAt: null,
      }],
    );

    const result = await enrichedDevicesForOrg(ORG_ID, {
      page: 1,
      limit: 50,
      timezone: 'America/Denver',
    });

    expect(result.data[0]).toMatchObject({
      lastSeenAt: 'Sep 2, 2026, 5:00 AM MDT',
      lastPatchAt: 'Aug 31, 2026, 6:00 PM MDT',
      lastBackupAt: 'Sep 2, 2026, 2:00 AM MDT',
    });
  });

  it('returns the enriched customer projection with explicit org scoping', async () => {
    state.rows.push(
      [{ count: 1 }],
      [{
        id: 'd-1',
        hostname: 'Laptop',
        displayName: 'Alice laptop',
        osType: 'windows',
        osVersion: '11',
        status: 'online',
        lastSeenAt: new Date('2026-09-02T11:00:00Z'),
        lastPatchAt: new Date('2026-09-01T00:00:00Z'),
        realTimeProtection: true,
        provider: 'windows_defender',
        avProducts: [{ displayName: 'Defender', provider: 'windows_defender' }],
        securityUpdatedAt: new Date('2026-09-02T10:00:00Z'),
        hasS1Agent: false,
        hasHuntressAgent: false,
        encryption: 'encrypted',
        lastBackupAt: new Date('2026-09-02T08:00:00Z'),
        warrantyEndsAt: '2027-01-01',
      }],
    );

    await expect(
      enrichedDevicesForOrg(ORG_ID, {
        page: 1,
        limit: 50,
        timezone: 'America/Denver',
      }),
    ).resolves.toEqual({
      data: [{
        id: 'd-1',
        hostname: 'Laptop',
        displayName: 'Alice laptop',
        osType: 'windows',
        osVersion: '11',
        status: 'online',
        lastSeenAt: 'Sep 2, 2026, 5:00 AM MDT',
        lastPatchAt: 'Aug 31, 2026, 6:00 PM MDT',
        protection: 'protected',
        encryption: 'encrypted',
        lastBackupAt: 'Sep 2, 2026, 2:00 AM MDT',
        warrantyEndsAt: '2027-01-01',
      }],
      pagination: { page: 1, limit: 50, total: 1 },
    });

    const dialect = new PgDialect();
    const queries = state.wheres.map((where) =>
      dialect.sqlToQuery(where as SQL),
    );
    for (const query of queries) expect(query.params).toContain(ORG_ID);
    expect(queries.some(({ sql }) => sql.includes('"devices"."org_id" ='))).toBe(true);

    const projection = state.selections[1]!;
    const scopedProjectionSql = [
      ['lastPatchAt', '"device_patches"."org_id" ='],
      ['hasS1Agent', '"s1_agents"."org_id" ='],
      ['hasHuntressAgent', '"huntress_agents"."org_id" ='],
      ['lastBackupAt', '"backup_jobs"."org_id" ='],
    ] as const;
    for (const [key, predicate] of scopedProjectionSql) {
      const query = dialect.sqlToQuery(projection[key] as SQL);
      expect(query.sql).toContain(predicate);
      expect(query.params).toContain(ORG_ID);
    }

    // #5396: the device list's "last backup" is the newest restore point, so a
    // completed_with_errors run (a restore point with file failures) counts.
    const lastBackup = dialect.sqlToQuery(projection.lastBackupAt as SQL);
    for (const status of ['completed', 'completed_with_errors', 'partial']) {
      expect(`${lastBackup.sql} ${JSON.stringify(lastBackup.params)}`).toContain(`${status}`);
    }
    expect(lastBackup.params).toContain('completed_with_errors');

    const scopedJoinSql = [
      '"security_status"."org_id" =',
      '"device_warranty"."org_id" =',
    ];
    expect(state.leftJoins).toHaveLength(2);
    state.leftJoins.forEach((join, index) => {
      const query = dialect.sqlToQuery(join[1] as SQL);
      expect(query.sql).toContain(scopedJoinSql[index]);
      expect(query.params).toContain(ORG_ID);
    });

    const orderBy = state.orderBys[0]!.map((expression) =>
      dialect.sqlToQuery(expression as SQL).sql,
    );
    expect(orderBy[0]).toContain('coalesce(nullif("devices"."display_name", \'\'), "devices"."hostname")');
    expect(orderBy[1]).toContain('"devices"."id" asc');
  });

  // #8166: the devices list classifies protection exactly like the security page.
  describe('EDR visibility flag', () => {
    const edrOnlyRow = {
      id: 'd-2', hostname: 'WS', displayName: null, osType: 'windows', osVersion: '11', status: 'online',
      lastSeenAt: null, lastPatchAt: null, realTimeProtection: null, provider: null, avProducts: null,
      securityUpdatedAt: null, hasS1Agent: false, hasHuntressAgent: false, hasEdrEndpoint: true,
      encryption: null, lastBackupAt: null, warrantyEndsAt: null,
    };

    it('flag off: no EDR column selected and an EDR-only device is not protected', async () => {
      state.rows.push([{ count: 1 }], [edrOnlyRow]);
      const out = await enrichedDevicesForOrg(ORG_ID, { page: 1, limit: 50, timezone: 'UTC' });
      expect(state.selections[1]).not.toHaveProperty('hasEdrEndpoint');
      expect(out.data[0]!.protection).toBe('unknown');
    });

    it('flag on: a healthy+online linked endpoint makes the device protected (org-scoped predicate)', async () => {
      edrFlag.on = true;
      state.rows.push([{ count: 1 }], [edrOnlyRow]);
      const out = await enrichedDevicesForOrg(ORG_ID, { page: 1, limit: 50, timezone: 'UTC' });
      const query = new PgDialect().sqlToQuery(state.selections[1]!.hasEdrEndpoint as SQL);
      expect(query.sql).toContain("e.health = 'healthy'");
      expect(query.sql).toContain('e.online is true');
      expect(query.params).toContain(ORG_ID);
      expect(out.data[0]!.protection).toBe('protected');
    });

    it('flag on: an unhealthy endpoint (predicate false) never upgrades the device', async () => {
      edrFlag.on = true;
      state.rows.push([{ count: 1 }], [{ ...edrOnlyRow, hasEdrEndpoint: false }]);
      const out = await enrichedDevicesForOrg(ORG_ID, { page: 1, limit: 50, timezone: 'UTC' });
      expect(out.data[0]!.protection).toBe('unknown');
    });
  });

  it('streams the UI projection and neutralizes spreadsheet formulas', async () => {
    state.rows.push(
      [{ count: 1 }],
      [{
        id: 'd-1',
        hostname: '=cmd',
        displayName: null,
        osType: 'windows',
        osVersion: '11',
        status: 'online',
        lastSeenAt: null,
        lastPatchAt: null,
        realTimeProtection: null,
        provider: null,
        avProducts: [{ displayName: 'Defender' }],
        securityUpdatedAt: null,
        hasS1Agent: false,
        hasHuntressAgent: false,
        encryption: null,
        lastBackupAt: null,
        warrantyEndsAt: null,
      }],
    );

    let csv = '';
    for await (const chunk of devicesCsvForOrg(ORG_ID, {
      timezone: 'UTC',
    })) csv += chunk;

    expect(csv).toContain(
      '"Device","Type","Status","Last online","Last patch","Protection","Encryption","Last backup","Warranty ends"',
    );
    expect(csv).toContain("'=cmd");
  });

  it('names a device with an empty display name by its hostname in the CSV, as the lists do', async () => {
    state.rows.push([{ count: 1 }], [{ id: 'd-3', hostname: 'bravo', displayName: '', osType: 'windows', status: 'online' }]);
    let csv = '';
    for await (const chunk of devicesCsvForOrg(ORG_ID, { timezone: 'UTC' })) csv += chunk;
    expect(csv).toContain('"bravo"');
  });
});
