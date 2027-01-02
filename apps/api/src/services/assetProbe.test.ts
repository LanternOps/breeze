import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const captured: { sets: Record<string, unknown>[]; wheres: unknown[] } = { sets: [], wheres: [] };
let updateReturning: unknown[] = [];

vi.mock('../db', () => ({
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        captured.sets.push(values);
        return {
          where: (condition: unknown) => {
            captured.wheres.push(condition);
            return { returning: () => Promise.resolve(updateReturning) };
          },
        };
      },
    }),
  },
}));

import { discoveredAssets } from '../db/schema';
import { applyClusterWaiterMessage } from './clusterWaiters';
import { CLUSTER_WAITER_RECEIVED_METRIC } from './clusterWaitersMetrics';
import { metricsRegistry } from './metricsRegistry';
import {
  buildProbeCommandId,
  parseProbeCommandId,
  awaitProbeResult,
  applyProbeResult,
} from './assetProbe';

const ASSET = '33333333-3333-4333-8333-333333333333';
const dialect = new PgDialect();
const render = (v: unknown) => dialect.sqlToQuery(v as SQL).sql;

beforeEach(() => { captured.sets = []; captured.wheres = []; updateReturning = []; });

describe('probe command ids', () => {
  it('round-trips the asset id', () => {
    const id = buildProbeCommandId(ASSET);
    expect(id.startsWith(`probe-${ASSET}-`)).toBe(true);
    expect(parseProbeCommandId(id)).toBe(ASSET);
  });

  it('rejects ids that are not probes', () => {
    expect(parseProbeCommandId('snmp-abc-123')).toBeNull();
    expect(parseProbeCommandId(`mon-${ASSET}-1`)).toBeNull();
    expect(parseProbeCommandId('probe-not-a-uuid-1')).toBeNull();
    expect(parseProbeCommandId(`probe-${ASSET}`)).toBeNull();
  });

  it('two probes of one asset in the same millisecond get different ids', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_765_000_000_000);
    try {
      const first = buildProbeCommandId(ASSET);
      const second = buildProbeCommandId(ASSET);
      expect(second).not.toBe(first);
      expect(parseProbeCommandId(first)).toBe(ASSET);
      expect(parseProbeCommandId(second)).toBe(ASSET);
      expect(second.length).toBeLessThanOrEqual(80); // discovered_assets.last_probe_ref is varchar(80)
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('still reads a probe id minted before the nonce (a probe in flight across a deploy)', () => {
    expect(parseProbeCommandId(`probe-${ASSET}-1765000000000`)).toBe(ASSET);
    expect(parseProbeCommandId(`probe-${ASSET}-1765000000000-zz`)).toBeNull();
  });

  it('never collides with the software-install id shape', () => {
    expect(parseProbeCommandId('sw-install-a-b-0')).toBeNull();
  });
});

describe('applyProbeResult', () => {
  const base = {
    commandId: buildProbeCommandId(ASSET),
    assetId: ASSET,
    expectedIp: '10.0.0.5',
    expectedSiteId: '44444444-4444-4444-8444-444444444444',
    status: 'ok' as const,
    responseMs: 4,
    error: null,
  };

  it('writes the outcome and reports true when the CAS matches', async () => {
    updateReturning = [{ id: ASSET }];
    await expect(applyProbeResult(base)).resolves.toBe(true);
    expect(captured.sets[0]).toMatchObject({ lastProbeStatus: 'ok', lastProbeResponseMs: 4 });
  });

  // The mock's `where` returns whatever `updateReturning` says regardless of
  // the condition passed in, so the assertions above pass even if the WHERE
  // clause is missing predicates entirely. Render the captured condition
  // through the real Postgres dialect and assert every load-bearing
  // predicate from the doc comment above `applyProbeResult` is present, so a
  // deleted predicate fails here instead of only failing silently in prod.
  it('stores a fractional response time: the agent reports ping times in fractions of a millisecond', () => {
    expect(discoveredAssets.lastProbeResponseMs.getSQLType()).toBe('real');
  });

  it('CAS WHERE clause carries every load-bearing predicate', async () => {
    updateReturning = [{ id: ASSET }];
    await applyProbeResult(base);

    const sql = render(captured.wheres[0]);
    expect(sql).toContain('last_probe_ref');
    expect(sql).toContain('last_probe_status');
    expect(sql).toContain('ip_address');
    expect(sql).toContain('site_id');
    expect(sql).toContain('"id"');
  });

  it('reports false and writes nothing durable when the asset moved', async () => {
    updateReturning = [];
    await expect(applyProbeResult({ ...base, expectedSiteId: 'other-site' })).resolves.toBe(false);
  });

  it('resolves a waiting awaitProbeResult with the outcome', async () => {
    updateReturning = [{ id: ASSET }];
    const waiting = awaitProbeResult(base.commandId, 1_000);
    await applyProbeResult(base);
    await expect(waiting).resolves.toEqual({ status: 'ok', responseMs: 4, error: null });
  });

  it('does NOT resolve the waiter when the CAS rejected the result', async () => {
    updateReturning = [];
    const waiting = awaitProbeResult(base.commandId, 60);
    await applyProbeResult(base);
    await expect(waiting).resolves.toBeNull();
  });
});

describe('awaitProbeResult', () => {
  it('resolves null on timeout and leaves no registry entry behind', async () => {
    await expect(awaitProbeResult('probe-nobody-1', 20)).resolves.toBeNull();
    // A second wait on the same id must not see a stale resolver.
    await expect(awaitProbeResult('probe-nobody-1', 20)).resolves.toBeNull();
  });
});

describe('a probe id is used once', () => {
  it('a signal for an earlier probe of the asset, in the same millisecond, does not settle the later one', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_765_000_000_000);
    let first: string;
    let second: string;
    try {
      first = buildProbeCommandId(ASSET);
      second = buildProbeCommandId(ASSET);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    const waiting = awaitProbeResult(second, 300);
    let settled: unknown = 'pending';
    void waiting.then((outcome) => { settled = outcome; });
    applyClusterWaiterMessage(JSON.stringify({ v: 1, op: 'resolved', origin: 'instance-peer', ns: 'asset-probe', id: first }));
    await new Promise((done) => { setTimeout(done, 50); });
    expect(settled).toBe('pending');
    await expect(waiting).resolves.toBeNull();
  });
});

describe('a cancel from another API process', () => {
  it('is never taken by the probe waiters: rejected, counted, and the waiter stays', async () => {
    const id = buildProbeCommandId(ASSET);
    const waiting = awaitProbeResult(id, 300);
    let settled: unknown = 'pending';
    void waiting.then((outcome) => { settled = outcome; });
    const read = async () => (await metricsRegistry.getSingleMetric(CLUSTER_WAITER_RECEIVED_METRIC)!.get())
      .values.find((v) => v.labels.ns === 'asset-probe' && v.labels.op === 'cancel' && v.labels.result === 'rejected')?.value ?? 0;
    const before = await read();
    applyClusterWaiterMessage(JSON.stringify({ v: 1, op: 'cancel', origin: 'instance-peer', ns: 'asset-probe', prefix: 'probe-', code: 'tunnel_closed' }));
    await new Promise((done) => { setTimeout(done, 50); });
    expect(settled).toBe('pending');
    expect(await read()).toBe(before + 1);
    await expect(waiting).resolves.toBeNull();
  });
});
