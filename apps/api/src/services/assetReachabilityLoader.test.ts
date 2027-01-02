import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Rows handed back, in order, to successive `db.select()` chains. */
let selectResults: unknown[][] = [];
const captured: { wheres: unknown[]; joins: unknown[]; innerJoins: unknown[]; orders: unknown[][] } = { wheres: [], joins: [], innerJoins: [], orders: [] };

vi.mock('../db', () => {
  const chain = () => {
    const rows = selectResults.shift() ?? [];
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.leftJoin = (_table: unknown, condition: unknown) => { captured.joins.push(condition); return c; };
    c.innerJoin = (_table: unknown, condition: unknown) => { captured.innerJoins.push(condition); return c; };
    c.where = (condition: unknown) => { captured.wheres.push(condition); return c; };
    c.orderBy = (...terms: unknown[]) => { captured.orders.push(terms); return c; };
    c.limit = () => Promise.resolve(rows);
    c.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, err);
    return c;
  };
  return { db: { select: () => chain() } };
});

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { loadReachabilityInputs, loadReachability } from './assetReachabilityLoader';

const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-09-16T12:00:00.000Z');

beforeEach(() => {
  selectResults = [];
  captured.wheres = [];
  captured.joins = [];
  captured.innerJoins = [];
  captured.orders = [];
});

describe('loadReachabilityInputs', () => {
  it('reads the profile schedule only from a profile in the asset org and site', async () => {
    await loadReachabilityInputs([A1]);
    const rendered = captured.joins.map((join) => new PgDialect().sqlToQuery(join as SQL).sql);
    const profileJoin = rendered.find((sql) => sql.includes('"discovery_profiles"."id"'));
    expect(profileJoin).toBeDefined();
    expect(profileJoin).toContain('"discovery_profiles"."org_id" = "discovered_assets"."org_id"');
    expect(profileJoin).toContain('"discovery_profiles"."site_id" = "discovered_assets"."site_id"');
  });

  describe('means the enrollment and the checks of the network asset list', () => {
    const render = (part: unknown) => new PgDialect().sqlToQuery(part as SQL).sql;
    beforeEach(async () => {
      selectResults = [[{ id: A1 }]];
      await loadReachabilityInputs([A1]);
    });

    it('takes the active enrollment, then the newest, then the highest id', () => {
      expect(captured.orders).toHaveLength(1);
      expect(captured.orders[0]!.slice(1).map(render)).toEqual([
        '"snmp_devices"."is_active" desc', '"snmp_devices"."created_at" desc', '"snmp_devices"."id" desc',
      ]);
    });

    it.each(['snmp_devices', 'network_monitors'])('counts a row of %s only in the organization of the asset', (table) => {
      const join = captured.innerJoins.map(render).find((sql) => sql.includes(`"${table}"."asset_id"`));
      expect(join).toBeDefined();
      expect(join).toContain(`"discovered_assets"."id" = "${table}"."asset_id"`);
      expect(join).toContain(`"discovered_assets"."org_id" = "${table}"."org_id"`);
    });

    it('leaves out a retired check', () => {
      expect(render(captured.wheres[2])).toContain('"network_monitors"."retired_at" is null');
    });
  });

  it('returns an empty map without touching the database for an empty id list', async () => {
    const result = await loadReachabilityInputs([]);
    expect(result.size).toBe(0);
    expect(captured.wheres).toHaveLength(0);
  });

  it('assembles asset, snmp, monitors and scan interval per asset', async () => {
    selectResults = [
      // 1. assets (+ profile schedule via last_job_id -> discovery_jobs -> discovery_profiles)
      [
        {
          id: A1, isOnline: true, statusObservedAt: NOW, statusSource: 'scan', lastSeenAt: NOW,
          lastProbeAt: null, lastProbeStatus: null, lastProbeResponseMs: null,
          profileSchedule: { type: 'interval', intervalMinutes: 30 },
        },
        {
          id: A2, isOnline: false, statusObservedAt: null, statusSource: null, lastSeenAt: null,
          lastProbeAt: null, lastProbeStatus: null, lastProbeResponseMs: null,
          profileSchedule: { type: 'cron', cron: '0 * * * *' },
        },
      ],
      // 2. snmp devices (DISTINCT ON asset_id)
      [{ assetId: A1, isActive: true, lastStatus: 'online', lastPolled: NOW, lastPollAttemptedAt: NOW, pollingInterval: 300, consecutiveFailures: 0 }],
      // 3. host-class network monitors
      [{ assetId: A1, id: 'mon-1', monitorType: 'icmp_ping', isActive: true, lastStatus: 'online', lastChecked: NOW, lastResponseMs: 3, pollingInterval: 60 }],
    ];

    const map = await loadReachabilityInputs([A1, A2]);

    expect(map.get(A1)!.scanIntervalSeconds).toBe(1800);
    expect(map.get(A1)!.snmpDevice!.lastStatus).toBe('online');
    expect(map.get(A1)!.networkMonitors).toHaveLength(1);
    // A cron schedule yields no interval — the service falls back to 24 h.
    expect(map.get(A2)!.scanIntervalSeconds).toBeNull();
    expect(map.get(A2)!.snmpDevice).toBeNull();
    expect(map.get(A2)!.networkMonitors).toEqual([]);
  });

  it('omits an asset id that does not resolve to a row', async () => {
    selectResults = [[], [], []];
    const map = await loadReachabilityInputs([A1]);
    expect(map.has(A1)).toBe(false);
  });
});

describe('loadReachability', () => {
  it('derives per asset with a single injected clock', async () => {
    selectResults = [
      [{ id: A1, isOnline: true, statusObservedAt: NOW, statusSource: 'unifi', lastSeenAt: NOW, lastProbeAt: null, lastProbeStatus: null, lastProbeResponseMs: null, profileSchedule: null }],
      [],
      [],
    ];
    const map = await loadReachability([A1], NOW);
    expect(map.get(A1)!.state).toBe('responding');
    expect(map.get(A1)!.source).toBe('unifi');
  });
});
