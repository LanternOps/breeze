/**
 * #13824 — the quiet period's claims against real Redis (and real Postgres,
 * where a claim asks for a run of the item an execute job is still running).
 *
 * `getRedis` hands out two connections in turn, so concurrent claims meet in
 * Redis as those of two processes would. What the worker does with a claim is
 * in configPolicyMultiTrigger.integration.test.ts.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { connections } = vi.hoisted(() => ({ connections: { list: [] as unknown[], next: 0 } }));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getRedis: () => connections.list[connections.next++ % connections.list.length] ?? null,
}));

import { withSystemDbAccessContext } from '../../db';
import { claimAutomationDevices, configPolicyRunIdFor } from '../../services/automationQuietPeriod';
import { getTestRedis } from './setup';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TEN = Date.UTC(2027, 5, 1, 10, 0);
const slotKey = (at: number) => new Date(at).toISOString().slice(0, 16).replace(/[-T:]/g, '');

beforeAll(() => {
  connections.list = [getTestRedis().duplicate({ commandTimeout: 10_000 }), getTestRedis().duplicate({ commandTimeout: 10_000 })];
});
afterAll(async () => {
  for (const redis of connections.list as Redis[]) await redis.quit();
});

function item(quietPeriodMinutes: number) {
  const configPolicyId = randomUUID();
  const itemKey = randomUUID();
  const triggerKey = randomUUID();
  const key = (deviceId: string) => `automation-quiet:${configPolicyId}:${itemKey}:${deviceId}`;
  const claim = (occurrenceKey: string, now: number, deviceIds: string[]) => withSystemDbAccessContext(() => claimAutomationDevices({
    configPolicyId, itemKey, occurrenceKey, deviceIds, quietPeriodMinutes,
    runId: configPolicyRunIdFor(configPolicyId, occurrenceKey), now: new Date(now),
  }));
  const slot = (at: number) => `${itemKey}:${triggerKey}:schedule:${slotKey(at)}`;
  const event = (deviceId: string) => `${itemKey}:${triggerKey}:event:${deviceId}:${randomUUID()}`;
  const runId = (occurrenceKey: string) => configPolicyRunIdFor(configPolicyId, occurrenceKey);
  return { key, claim, slot, event, runId };
}

describe('config-policy automation quiet-period claims (#13824)', () => {
  it('two processes at the same moment: of the occurrences within one period, one gets each device', async () => {
    for (let round = 0; round < 10; round++) {
      const { claim, slot, key } = item(60);
      const devices = Array.from({ length: 20 }, () => randomUUID());
      const slots = [0, 15, 30, 45].map((m) => slot(TEN + m * MINUTE));
      const claims = await Promise.all(slots.map((occurrence) => claim(occurrence, TEN + 45 * MINUTE, devices)));
      for (const deviceId of devices) {
        expect(claims.filter((c) => c.allowed.includes(deviceId))).toHaveLength(1);
        expect(claims.filter((c) => c.covered.some((d) => d.deviceId === deviceId))).toHaveLength(3);
        expect((await getTestRedis().get(key(deviceId)))!.split(',')).toHaveLength(1);
      }
    }
  });

  it('two processes at the same moment: occurrences a period or more apart all get the device, and none is lost from the key', async () => {
    for (let round = 0; round < 10; round++) {
      const { claim, slot, key, runId } = item(60);
      const devices = Array.from({ length: 20 }, () => randomUUID());
      const slots = [TEN, TEN + HOUR, TEN + 2 * HOUR];
      const claims = await Promise.all(slots.map((at) => claim(slot(at), TEN + 2 * HOUR - MINUTE, devices)));
      for (const c of claims) expect(c.allowed).toEqual(devices);
      const expected = slots.map((at) => `${at}|${runId(slot(at))}`).join(',');
      for (const deviceId of devices) expect(await getTestRedis().get(key(deviceId))).toBe(expected);
    }
  });

  it('one occurrence claimed by two processes at once is one run for both', async () => {
    const { claim, slot } = item(60);
    const deviceId = randomUUID();
    const [a, b] = await Promise.all([claim(slot(TEN), TEN, [deviceId]), claim(slot(TEN), TEN, [deviceId])]);
    expect([a.allowed, b.allowed]).toEqual([[deviceId], [deviceId]]);
    expect([...a.held, ...b.held]).toEqual([deviceId]);
  });

  it('the key outlives the period by the time a late slot is accepted, and no longer', async () => {
    const { claim, slot, key } = item(60);
    const deviceId = randomUUID();
    await claim(slot(TEN), TEN + 7 * MINUTE, [deviceId]);
    const ttl = await getTestRedis().pttl(key(deviceId));
    expect(ttl).toBeGreaterThan(2 * HOUR - MINUTE);
    expect(ttl).toBeLessThanOrEqual(2 * HOUR);
  });

  it('release takes only its own claim out and keeps the key\'s expiry; the last one deletes the key', async () => {
    const { claim, slot, key, runId } = item(60);
    const deviceId = randomUUID();
    const first = await claim(slot(TEN), TEN, [deviceId]);
    const second = await claim(slot(TEN + HOUR), TEN + HOUR, [deviceId]);
    await getTestRedis().pexpire(key(deviceId), HOUR);

    await second.release();
    expect(await getTestRedis().get(key(deviceId))).toBe(`${TEN}|${runId(slot(TEN))}`);
    const ttl = await getTestRedis().pttl(key(deviceId));
    expect(ttl).toBeGreaterThan(HOUR - MINUTE);
    expect(ttl).toBeLessThanOrEqual(HOUR);

    await first.release();
    expect(await getTestRedis().exists(key(deviceId))).toBe(0);
  });

  it('a value in the old form covers for the rest of its period, then never again', async () => {
    const { claim, slot, event, key } = item(60);
    const deviceId = randomUUID();
    // Processed 10:07 with an expiry of the period: 50 minutes left at 10:17.
    await getTestRedis().set(key(deviceId), 'old-run', 'PX', 50 * MINUTE);
    const now = TEN + 17 * MINUTE;
    expect((await claim(event(deviceId), now, [deviceId])).covered).toEqual([{ deviceId, runId: 'old-run' }]);
    const next = await claim(slot(TEN + 67 * MINUTE), now, [deviceId]);
    expect(next.allowed).toEqual([deviceId]);

    // Without an expiry it would otherwise stand for ever.
    const other = randomUUID();
    await getTestRedis().set(key(other), 'old-run');
    expect((await claim(event(other), now, [other])).allowed).toEqual([other]);
    expect(await getTestRedis().pttl(key(other))).toBeGreaterThan(0);
  });
});
