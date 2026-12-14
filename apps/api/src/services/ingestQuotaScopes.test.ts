import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { checkAndConsumeDeviceThenOrgIngestQuota } from './ingestQuotaScopes';

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = new Date('2026-12-08T12:00:00.000Z');

/** In-memory counters with the INCRBY/EXPIRE/MULTI subset the quota uses. */
function fakeRedis() {
  const counters = new Map<string, number>();
  const redis = {
    multi() {
      const ops: Array<() => [null, number]> = [];
      const chain = {
        incrby(key: string, by: number) {
          ops.push(() => {
            const next = (counters.get(key) ?? 0) + by;
            counters.set(key, next);
            return [null, next];
          });
          return chain;
        },
        expire() {
          ops.push(() => [null, 1]);
          return chain;
        },
        async exec() {
          return ops.map((op) => op());
        },
      };
      return chain;
    },
  };
  const read = (scope: 'device' | 'org', unit: 'rows' | 'bytes') => {
    let total = 0;
    for (const [key, value] of counters) {
      if (key.includes(`:${unit}:${scope}:`)) total += value;
    }
    return total;
  };
  return { redis: redis as unknown as Redis, read };
}

const LIMITS = {
  device: { maxRows: 10, maxBytes: 1_000_000 },
  org: { maxRows: 100, maxBytes: 10_000_000 },
};

function consume(redis: Redis, rows: number) {
  return checkAndConsumeDeviceThenOrgIngestQuota({
    redis,
    prefix: 'agent_logs',
    deviceId: DEVICE_ID,
    orgId: ORG_ID,
    rows,
    bytes: rows * 100,
    ...LIMITS,
    now: NOW,
  });
}

describe('checkAndConsumeDeviceThenOrgIngestQuota', () => {
  it('charges a batch within both budgets to the device and the org', async () => {
    const { redis, read } = fakeRedis();

    const result = await consume(redis, 4);

    expect(result.allowed).toBe(true);
    expect(read('device', 'rows')).toBe(4);
    expect(read('org', 'rows')).toBe(4);
    expect(read('org', 'bytes')).toBe(400);
  });

  it('a device past its quota leaves the org counter unchanged', async () => {
    const { redis, read } = fakeRedis();
    await consume(redis, 10); // the device's whole budget, charged to both
    expect(read('org', 'rows')).toBe(10);

    for (let i = 0; i < 50; i++) {
      const refused = await consume(redis, 10);
      expect(refused.allowed).toBe(false);
      expect(refused.org).toBeNull();
    }

    expect(read('org', 'rows')).toBe(10);
    expect(read('org', 'bytes')).toBe(1000);
  });

  it('refuses a batch the org budget is past, after charging the device', async () => {
    const { redis, read } = fakeRedis();
    const orgFull = { device: { maxRows: 1_000, maxBytes: 10_000_000 }, org: { maxRows: 5, maxBytes: 10_000_000 } };

    const first = await checkAndConsumeDeviceThenOrgIngestQuota({
      redis, prefix: 'agent_logs', deviceId: DEVICE_ID, orgId: ORG_ID, rows: 6, bytes: 600, ...orgFull, now: NOW,
    });

    expect(first.allowed).toBe(false);
    expect(first.device.allowed).toBe(true);
    expect(first.org?.allowed).toBe(false);
    expect(read('device', 'rows')).toBe(6);
  });

  it('admits when no Redis client is available (the quota fails open)', async () => {
    const result = await checkAndConsumeDeviceThenOrgIngestQuota({
      redis: null, prefix: 'agent_logs', deviceId: DEVICE_ID, orgId: ORG_ID, rows: 1, bytes: 1, ...LIMITS, now: NOW,
    });

    expect(result.allowed).toBe(true);
  });
});
