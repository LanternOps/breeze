import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = {
  sadd: vi.fn(async () => 1),
  srem: vi.fn(async () => 1),
  smembers: vi.fn(async (): Promise<string[]> => []),
  mget: vi.fn(async (..._keys: string[]): Promise<Array<string | null>> => []),
  exists: vi.fn(async () => 1),
  get: vi.fn(async (): Promise<string | null> => null),
  eval: vi.fn(async (..._args: unknown[]): Promise<unknown> => 1),
  hdel: vi.fn(async () => 1),
  hmget: vi.fn(async (..._args: string[]): Promise<Array<string | null>> => []),
  set: vi.fn(async (..._args: unknown[]): Promise<unknown> => 'OK'),
};
vi.mock('./redis', () => ({ getRedis: vi.fn(() => redisMock) }));
const features = vi.hoisted(() => [] as string[]);
vi.mock('./serverFeatureNames', async (importOriginal) => ({
  ...await importOriginal<typeof import('./serverFeatureNames')>(), SERVER_FEATURES: features,
}));

import { getRedis } from './redis';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import { RELAY_SHARD_OWNER_TTL_MS, RELAY_SHARD_REFRESH_INTERVAL_MS } from './agentCommandRelayShard';
import { agentCommandRelayQueueName, relayShardOwnerKey } from './agentCommandRelay';
import {
  INSTANCE_INDEX_KEY,
  INSTANCE_LOAD_TTL_MS,
  INSTANCE_SERVING_KEY,
  instanceLoadKey,
  publishLoadState,
  readPeerLoads,
  setLoadStateSource,
  INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS,
  PEER_VIEW_MAX_AGE_MS,
  UNSUPPORTED_TOPOLOGY_GRACE_MS,
  UNSUPPORTED_TOPOLOGY_METRIC,
  checkInstanceTopology,
  claimDrainWhileOthersServe,
  encodeInstanceRecord,
  hasServingStateSource,
  publishServingState,
  setServingStateSource,
  instanceOwnerKey,
  listLiveInstances,
  parseInstanceRecord,
  provenPeerInstances,
  readInstanceLiveness,
  readInstanceSlot,
  registerInstance,
  instanceIdFromRelayQueueName,
} from './instanceRegistry';

const record = (role: string) => JSON.stringify({ v: 1, token: 't', instanceId: 'x', role, version: '1.0.0', startedAt: '2026-12-15T00:00:00.000Z', slot: null });

async function gaugeValue(): Promise<number | undefined> {
  const metric = metricsRegistry.getSingleMetric(UNSUPPORTED_TOPOLOGY_METRIC);
  return (await metric!.get()).values[0]?.value;
}

describe('instanceRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisMock.smembers.mockReset();
    redisMock.smembers.mockResolvedValue([]);
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
  });

  it('is the relay shard owner key, on the same clock (no second liveness clock)', () => {
    expect(instanceOwnerKey('abc')).toBe(relayShardOwnerKey('abc'));
    expect(INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS).toBe(RELAY_SHARD_REFRESH_INTERVAL_MS);
    expect(RELAY_SHARD_OWNER_TTL_MS).toBe(30_000);
    // A crashed predecessor's key expires inside the grace.
    expect(UNSUPPORTED_TOPOLOGY_GRACE_MS).toBeGreaterThanOrEqual(RELAY_SHARD_OWNER_TTL_MS + RELAY_SHARD_REFRESH_INTERVAL_MS);
  });

  it('encodes this process: token, instance, role, version, startedAt and a null slot', () => {
    const raw = encodeInstanceRecord('tok-1');
    expect(raw).toBe(encodeInstanceRecord('tok-1')); // fixed for the process: refresh compares it verbatim
    const parsed = JSON.parse(raw);
    expect(parsed).toMatchObject({ v: 1, token: 'tok-1', instanceId: INSTANCE_ID, role: 'all', slot: null });
    expect(typeof parsed.version).toBe('string');
    expect(Number.isNaN(Date.parse(parsed.startedAt))).toBe(false);
    expect(parseInstanceRecord(INSTANCE_ID, raw)).toEqual({
      instanceId: INSTANCE_ID, role: 'all', version: parsed.version, startedAt: parsed.startedAt, slot: null, features: [],
    });
  });

  it('a record names the features of this version', () => {
    features.push('alpha', 'beta');
    const raw = encodeInstanceRecord('tok-1');
    features.length = 0;
    expect(JSON.parse(raw).features).toEqual(['alpha', 'beta']);
    expect(parseInstanceRecord(INSTANCE_ID, raw).features).toEqual(['alpha', 'beta']);
  });

  it('an older record and a bare token have no features', () => {
    for (const raw of [record('api'), 'bare-token', '17', 'null']) expect(parseInstanceRecord('old', raw).features).toEqual([]);
  });

  it.each([['a text', 'alpha'], ['an object', { alpha: true }], ['a list with a number', ['alpha', 1]], ['null', null]])(
    'a features value that is no list of texts reads as none: %s', (_label, value) => {
      const raw = JSON.stringify({ ...JSON.parse(record('api')), features: value });
      expect(parseInstanceRecord('x', raw)).toMatchObject({ role: 'api', features: [] });
    });

  it('imports no feature check and no queue library', () => {
    const source = readFileSync(new URL('./instanceRegistry.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';/gm)].map((match) => match[1]);
    expect(imports.sort()).toEqual([
      '../config/env', '../version', './apiProcessDrainPacing', './instanceIdentity', './metricsRegistry', './redis',
      './serverFeatureNames', 'prom-client',
    ]);
    expect(readFileSync(new URL('./serverFeatureNames.ts', import.meta.url), 'utf8')).not.toMatch(/^import /m);
  });

  it('registers the slot of this process, and reads another one back by instance id', async () => {
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
    const raw = encodeInstanceRecord('tok-1');
    vi.unstubAllEnvs();
    expect(parseInstanceRecord(INSTANCE_ID, raw).slot).toBe('api-2');

    redisMock.get.mockResolvedValueOnce(raw);
    expect(await readInstanceSlot('other')).toBe('api-2');
    expect(redisMock.get).toHaveBeenCalledWith(instanceOwnerKey('other'));
    for (const none of [null, 'bare-token', record('api')]) {
      redisMock.get.mockResolvedValueOnce(none);
      expect(await readInstanceSlot('other')).toBeNull();
    }
    vi.mocked(getRedis).mockReturnValueOnce(null);
    await expect(readInstanceSlot('other')).rejects.toThrow(/Redis unavailable/);
  });

  it('reads a bare token (an older process) as a live instance of unknown role', () => {
    expect(parseInstanceRecord('old', '0f8fad5b-d9cb-469f-a165-70867728950e'))
      .toEqual({ instanceId: 'old', role: null, version: null, startedAt: null, slot: null, features: [] });
  });

  it('registerInstance adds the id to the discovery set', async () => {
    await registerInstance('abc');
    expect(redisMock.sadd).toHaveBeenCalledWith(INSTANCE_INDEX_KEY, 'abc');
  });

  it('readInstanceLiveness is EXISTS on the owner key, null without Redis, and rejects on failure', async () => {
    redisMock.exists.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('down') as never);
    await expect(readInstanceLiveness('a')).resolves.toBe(true);
    expect(redisMock.exists).toHaveBeenLastCalledWith('agent-relay-shard:a');
    await expect(readInstanceLiveness('a')).resolves.toBe(false);
    await expect(readInstanceLiveness('a')).rejects.toThrow('down');
    vi.mocked(getRedis).mockReturnValueOnce(null as never);
    await expect(readInstanceLiveness('a')).resolves.toBeNull();
  });

  it('lists members whose owner key exists and prunes the rest from the set', async () => {
    redisMock.smembers.mockResolvedValueOnce(['b', 'a']);
    redisMock.mget.mockResolvedValueOnce([record('api'), null]);
    const live = await listLiveInstances();
    expect(redisMock.mget).toHaveBeenCalledWith('agent-relay-shard:a', 'agent-relay-shard:b');
    expect(live).toEqual([{ instanceId: 'a', role: 'api', version: '1.0.0', startedAt: '2026-12-15T00:00:00.000Z', slot: null, features: [] }]);
    expect(redisMock.srem).toHaveBeenCalledWith(INSTANCE_INDEX_KEY, 'b');
    // Its published serving state goes with it.
    expect(redisMock.hdel).toHaveBeenCalledWith(INSTANCE_SERVING_KEY, 'b');
  });

  // Old-format processes (the previous release) register only in
  // agent-relay-queues and hold a bare-token owner key.
  const setsByKey = (sets: Record<string, string[]>) =>
    redisMock.smembers.mockImplementation(async (key?: string) => sets[key as string] ?? []);

  it('an old-format process registered only in agent-relay-queues is listed with unknown role', async () => {
    setsByKey({ 'api-instances': ['new'], 'agent-relay-queues': ['agent-command-relay-old', 'agent-command-relay-new'] });
    redisMock.mget.mockResolvedValueOnce([record('api'), 'bare-token-uuid']);
    const live = await listLiveInstances();
    expect(redisMock.mget).toHaveBeenCalledWith('agent-relay-shard:new', 'agent-relay-shard:old');
    expect(live).toEqual([
      { instanceId: 'new', role: 'api', version: '1.0.0', startedAt: '2026-12-15T00:00:00.000Z', slot: null, features: [] },
      { instanceId: 'old', role: null, version: null, startedAt: null, slot: null, features: [] },
    ]);
  });

  it('the legacy shared queue name is not an instance', async () => {
    setsByKey({ 'agent-relay-queues': ['agent-command-relay', 'agent-command-relay-', 'something-else', 'agent-command-relay-old'] });
    redisMock.mget.mockResolvedValueOnce(['bare-token-uuid']);
    const live = await listLiveInstances();
    expect(redisMock.mget).toHaveBeenCalledWith('agent-relay-shard:old');
    expect(live.map((i) => i.instanceId)).toEqual(['old']);
  });

  it('an expired old-format entry is not pruned from agent-relay-queues', async () => {
    setsByKey({ 'api-instances': ['gone-new'], 'agent-relay-queues': ['agent-command-relay-gone-old'] });
    redisMock.mget.mockResolvedValueOnce([null, null]);
    await expect(listLiveInstances()).resolves.toEqual([]);
    expect(redisMock.srem).toHaveBeenCalledTimes(1);
    expect(redisMock.srem).toHaveBeenCalledWith(INSTANCE_INDEX_KEY, 'gone-new');
    expect(redisMock.srem).not.toHaveBeenCalledWith('agent-relay-queues', expect.anything());
  });

  it('the local queue-name parser inverts agentCommandRelayQueueName', () => {
    const id = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    expect(instanceIdFromRelayQueueName(agentCommandRelayQueueName(id))).toBe(id);
    expect(instanceIdFromRelayQueueName('agent-command-relay')).toBeNull();
  });

  it('a failed prune does not fail the listing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.smembers.mockResolvedValueOnce(['a', 'b']);
    redisMock.mget.mockResolvedValueOnce([record('all'), null]);
    redisMock.srem.mockRejectedValueOnce(new Error('down') as never);
    await expect(listLiveInstances()).resolves.toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('flags a second live all-role process once per episode; a failed read changes nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t0 = 1_000_000;
    redisMock.smembers.mockResolvedValue(['a', 'b']);
    redisMock.mget.mockResolvedValue([record('all'), record('all')]);
    // Inside the grace: a restarted process briefly sees its crashed predecessor.
    await expect(checkInstanceTopology(t0)).resolves.toBe('overlap');
    await expect(checkInstanceTopology(t0 + UNSUPPORTED_TOPOLOGY_GRACE_MS - 1)).resolves.toBe('overlap');
    expect(await gaugeValue()).toBe(0);
    expect(error).not.toHaveBeenCalled();
    await expect(checkInstanceTopology(t0 + UNSUPPORTED_TOPOLOGY_GRACE_MS)).resolves.toBe('unsupported');
    await checkInstanceTopology(t0 + UNSUPPORTED_TOPOLOGY_GRACE_MS + 10_000);
    expect(await gaugeValue()).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain('unsupported topology');

    redisMock.smembers.mockRejectedValueOnce(new Error('down') as never);
    await expect(checkInstanceTopology(t0 + 60_000)).resolves.toBe('unknown');
    expect(await gaugeValue()).toBe(1);

    redisMock.mget.mockResolvedValue([record('all'), record('api')]);
    await expect(checkInstanceTopology(t0 + 70_000)).resolves.toBe('supported');
    expect(await gaugeValue()).toBe(0);
    // A new episode starts its own grace, then logs again.
    redisMock.mget.mockResolvedValue([record('all'), record('all')]);
    await expect(checkInstanceTopology(t0 + 80_000)).resolves.toBe('overlap');
    await expect(checkInstanceTopology(t0 + 80_000 + UNSUPPORTED_TOPOLOGY_GRACE_MS)).resolves.toBe('unsupported');
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
    warn.mockRestore();
    redisMock.smembers.mockReset();
    redisMock.mget.mockReset();
  });

  describe('provenPeerInstances: another process, on evidence only', () => {
    const STEP = INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS;
    const GRACE = UNSUPPORTED_TOPOLOGY_GRACE_MS;
    let t0 = 0;
    /** One check at `at` that finds this process and `ids` live. */
    const check = async (at: number, ...ids: string[]) => {
      const all = [INSTANCE_ID, ...ids].sort();
      redisMock.smembers.mockResolvedValueOnce(all).mockResolvedValueOnce([]);
      redisMock.mget.mockResolvedValueOnce(all.map(() => record('api')));
      await checkInstanceTopology(at);
    };
    // Far enough after the previous test that nothing it saw still counts.
    beforeEach(() => { t0 += 10_000_000; });

    it('counts a process once its record has outlived what a dead one leaves behind, and never this one', async () => {
      for (let at = 0; at < GRACE; at += STEP) {
        await check(t0 + at, 'peer');
        expect(provenPeerInstances(t0 + at)).toEqual([]);
      }
      // The clock alone proves nothing: the record must still be there at the grace.
      expect(provenPeerInstances(t0 + GRACE)).toEqual([]);
      await check(t0 + GRACE, 'peer', 'newcomer');
      expect(provenPeerInstances(t0 + GRACE)).toEqual(['peer']);
      await check(t0 + GRACE + STEP, 'newcomer');
      expect(provenPeerInstances(t0 + GRACE + STEP)).toEqual([]);
    });

    it('forgets every process on a failed read, and when checks stop', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let at = 0; at <= GRACE; at += STEP) await check(t0 + at, 'peer');
      const last = t0 + GRACE;
      expect(provenPeerInstances(last + PEER_VIEW_MAX_AGE_MS)).toEqual(['peer']);
      expect(provenPeerInstances(last + PEER_VIEW_MAX_AGE_MS + 1)).toEqual([]);
      // After such a gap it starts over: nobody watched in between.
      await check(last + PEER_VIEW_MAX_AGE_MS + 1 + GRACE, 'peer');
      expect(provenPeerInstances(last + PEER_VIEW_MAX_AGE_MS + 1 + GRACE)).toEqual([]);

      t0 += 1_000_000;
      for (let at = 0; at <= GRACE; at += STEP) await check(t0 + at, 'peer');
      redisMock.smembers.mockRejectedValueOnce(new Error('down') as never);
      await checkInstanceTopology(t0 + GRACE + STEP);
      expect(provenPeerInstances(t0 + GRACE + STEP)).toEqual([]);
      await check(t0 + GRACE + 2 * STEP, 'peer');
      expect(provenPeerInstances(t0 + GRACE + 2 * STEP)).toEqual([]);
      warn.mockRestore();
    });
  });

  describe('serving state of each process (#14262 review 2)', () => {
    const recordIn = (slot: string | null, role = 'api') =>
      JSON.stringify({ v: 1, token: 't', instanceId: 'x', role, version: '1.0.0', startedAt: '2026-12-15T00:00:00.000Z', slot });
    beforeEach(() => { setServingStateSource(null); vi.unstubAllEnvs(); });

    it('publishes nothing, and registers nothing new, with no source (no API slots configured)', async () => {
      expect(hasServingStateSource()).toBe(false);
      await expect(publishServingState()).resolves.toBe(false);
      await registerInstance(INSTANCE_ID);
      expect(redisMock.eval).not.toHaveBeenCalled();
      expect(redisMock.hdel).not.toHaveBeenCalled();
    });

    it('with a source, every refresh of this process publishes its generation and serving status', async () => {
      setServingStateSource(() => ({ generation: 4, status: 'draining' }));
      await registerInstance(INSTANCE_ID);
      expect(redisMock.sadd).toHaveBeenCalledWith(INSTANCE_INDEX_KEY, INSTANCE_ID);
      expect(redisMock.eval).toHaveBeenCalledWith(expect.stringContaining('HSET'), 1, INSTANCE_SERVING_KEY, INSTANCE_ID, '4', 'draining');
      redisMock.eval.mockClear();
      await registerInstance('someone-else');
      expect(redisMock.eval).not.toHaveBeenCalled();
    });

    it('a publish never lowers the generation: the script compares before it writes', async () => {
      setServingStateSource(() => ({ generation: 1, status: 'ok' }));
      await publishServingState();
      const script = String(redisMock.eval.mock.calls[0]![0]);
      expect(script).toMatch(/HGET/);
      expect(script).toMatch(/>\s*tonumber\(ARGV\[2\]\)/);
    });

    it('a publish that fails rejects (callers log it)', async () => {
      setServingStateSource(() => ({ generation: 1, status: 'ok' }));
      redisMock.eval.mockRejectedValueOnce(new Error('down'));
      await expect(publishServingState()).rejects.toThrow('down');
    });

    it('claims the drain against every other live process in another slot, in one script', async () => {
      vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
      redisMock.smembers.mockResolvedValueOnce(['p1', 'p3', INSTANCE_ID, 'old-self']);
      const records: Record<string, string> = {
        [instanceOwnerKey('p1')]: recordIn('api-1'),
        [instanceOwnerKey('p3')]: recordIn('api-3'),
        [instanceOwnerKey(INSTANCE_ID)]: recordIn('api-2'),
        // A record a dead predecessor in this slot left behind is never a peer.
        [instanceOwnerKey('old-self')]: recordIn('api-2'),
      };
      redisMock.mget.mockImplementationOnce(async (...keys: string[]) => keys.map((k) => records[k] ?? null));
      redisMock.eval.mockResolvedValueOnce(['p1']);
      const result = await claimDrainWhileOthersServe({ generation: 7, force: false });
      const call = redisMock.eval.mock.calls[0]!;
      expect(call.slice(1, 6)).toEqual([1, INSTANCE_SERVING_KEY, INSTANCE_ID, '7', '0']);
      expect(call.slice(6).sort()).toEqual(['p1', 'p3']);
      expect(result).toEqual({ servingPeers: ['api-1'] });
    });

    it('with no other live process the script still runs, so force publishes the drain', async () => {
      redisMock.smembers.mockResolvedValue([]);
      redisMock.eval.mockResolvedValueOnce([]);
      expect(await claimDrainWhileOthersServe({ generation: 1, force: true })).toEqual({ servingPeers: [] });
      expect(redisMock.eval.mock.calls[0]!.slice(1)).toEqual([1, INSTANCE_SERVING_KEY, INSTANCE_ID, '1', '1']);
    });

    it('fails closed: no Redis, or a failed read, rejects', async () => {
      vi.mocked(getRedis).mockReturnValueOnce(null);
      await expect(claimDrainWhileOthersServe({ generation: 1, force: false })).rejects.toThrow(/Redis unavailable/);
      redisMock.smembers.mockRejectedValueOnce(new Error('down') as never);
      await expect(claimDrainWhileOthersServe({ generation: 1, force: false })).rejects.toThrow('down');
      redisMock.smembers.mockResolvedValue([]);
      redisMock.eval.mockRejectedValueOnce(new Error('NOSCRIPT'));
      await expect(claimDrainWhileOthersServe({ generation: 1, force: false })).rejects.toThrow('NOSCRIPT');
    });
  });
  describe('admission level of each process (#14773)', () => {
    const recordIn = (slot: string | null) =>
      JSON.stringify({ v: 1, token: 't', instanceId: 'x', role: 'api', version: '1.0.0', startedAt: '2026-12-15T00:00:00.000Z', slot });
    beforeEach(() => { setServingStateSource(null); setLoadStateSource(null); vi.unstubAllEnvs(); });

    it('publishes nothing with no source (no API slots configured), and nothing for an unknown level', async () => {
      await expect(publishLoadState()).resolves.toBe(false);
      await registerInstance(INSTANCE_ID);
      expect(redisMock.set).not.toHaveBeenCalled();
      setLoadStateSource(() => null);
      await expect(publishLoadState()).resolves.toBe(false);
      expect(redisMock.set).not.toHaveBeenCalled();
    });

    it('writes its own key with an expiry shorter than two refreshes, on publish and on every refresh of this process', async () => {
      expect(INSTANCE_LOAD_TTL_MS).toBeGreaterThan(RELAY_SHARD_REFRESH_INTERVAL_MS);
      expect(INSTANCE_LOAD_TTL_MS).toBeLessThan(2 * RELAY_SHARD_REFRESH_INTERVAL_MS);
      let level = 2;
      setLoadStateSource(() => level);
      await expect(publishLoadState()).resolves.toBe(true);
      expect(redisMock.set).toHaveBeenCalledWith(instanceLoadKey(INSTANCE_ID), JSON.stringify({ v: 1, level: 2 }), 'PX', INSTANCE_LOAD_TTL_MS);
      level = 0;
      await registerInstance(INSTANCE_ID);
      expect(redisMock.set).toHaveBeenLastCalledWith(instanceLoadKey(INSTANCE_ID), JSON.stringify({ v: 1, level: 0 }), 'PX', INSTANCE_LOAD_TTL_MS);
      redisMock.set.mockClear();
      await registerInstance('someone-else');
      expect(redisMock.set).not.toHaveBeenCalled();
      redisMock.set.mockRejectedValueOnce(new Error('down'));
      await expect(publishLoadState()).rejects.toThrow('down');
    });

    it('reads every other live process in another slot: its serving status and its level, unknown when absent or malformed', async () => {
      vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
      redisMock.smembers.mockResolvedValueOnce(['p1', 'p3', 'p4', 'p5', INSTANCE_ID, 'old-self']);
      const records: Record<string, string> = {
        [instanceOwnerKey('p1')]: recordIn('api-1'),
        [instanceOwnerKey('p3')]: recordIn('api-3'),
        [instanceOwnerKey('p4')]: recordIn('api-4'),
        [instanceOwnerKey('p5')]: recordIn('api-5'),
        [instanceOwnerKey(INSTANCE_ID)]: recordIn('api-2'),
        [instanceOwnerKey('old-self')]: recordIn('api-2'),
        [instanceLoadKey('p1')]: JSON.stringify({ v: 1, level: 0 }),
        [instanceLoadKey('p3')]: JSON.stringify({ v: 1, level: 3 }),
        [instanceLoadKey('p4')]: JSON.stringify({ v: 1, level: 7 }),
        [instanceLoadKey('p5')]: 'garbage',
      };
      redisMock.mget.mockImplementation(async (...keys: string[]) => keys.map((k) => records[k] ?? null));
      const serving: Record<string, string> = { p1: '3:ok', p3: '1:draining', p4: '1:ok' };
      redisMock.hmget.mockImplementationOnce(async (_key: string, ...ids: string[]) => ids.map((id) => serving[id] ?? null));
      const peers = await readPeerLoads();
      expect(redisMock.hmget.mock.calls[0]![0]).toBe(INSTANCE_SERVING_KEY);
      expect(peers.sort((a, b) => a.instanceId.localeCompare(b.instanceId))).toEqual([
        { instanceId: 'p1', slot: 'api-1', status: 'ok', level: 0 },
        { instanceId: 'p3', slot: 'api-3', status: 'draining', level: 3 },
        { instanceId: 'p4', slot: 'api-4', status: 'ok', level: null },
        { instanceId: 'p5', slot: 'api-5', status: null, level: null },
      ]);
      redisMock.mget.mockReset();
      redisMock.mget.mockResolvedValue([]);
    });

    it('with no other live process it reads nothing more; with no Redis, or a failed read, it rejects', async () => {
      redisMock.smembers.mockResolvedValue([]);
      await expect(readPeerLoads()).resolves.toEqual([]);
      expect(redisMock.hmget).not.toHaveBeenCalled();
      vi.mocked(getRedis).mockReturnValueOnce(null);
      await expect(readPeerLoads()).rejects.toThrow(/Redis unavailable/);
      redisMock.smembers.mockRejectedValueOnce(new Error('down') as never);
      await expect(readPeerLoads()).rejects.toThrow('down');
    });
  });
});
