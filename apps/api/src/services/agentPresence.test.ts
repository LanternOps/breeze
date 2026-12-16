import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = {
  set: vi.fn(),
  get: vi.fn(),
  eval: vi.fn(),
  del: vi.fn(),
  mget: vi.fn(),
};
vi.mock('./redis', () => ({ getRedis: vi.fn(() => redisMock) }));

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getRedis } from './redis';
import {
  __resetAgentPresenceFailureLogForTests,
  AGENT_PRESENCE_TTL_MS,
  clearAgentPresence,
  createAgentPresenceHolder,
  nextAgentPresenceEpoch,
  probeAgentPresence,
  PRESENCE_BATCH_READ_SIZE,
  readAgentPresence,
  readAgentPresenceBatch,
  setAgentPresence,
  writeAgentPresenceFenced,
} from './agentPresence';

describe('agentPresence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks() resets call history but not a prior mockReturnValue —
    // re-anchor to the live redisMock so the "Redis unavailable" test's
    // `mockReturnValue(null)` doesn't leak into later tests.
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
    __resetAgentPresenceFailureLogForTests();
  });

  it('rate-limits failure warnings: one line per operation per minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValue(new Error('timeout'));
    for (let i = 0; i < 5; i += 1) await writeAgentPresenceFenced(`agent-${i}`, { instanceId: 'i', connectionToken: 't', epoch: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    redisMock.eval.mockReset();
    warn.mockRestore();
  });

  it('setAgentPresence SETs JSON with PX TTL', async () => {
    await setAgentPresence('agent-1', { instanceId: 'i-1', connectionToken: 't-1' });
    expect(redisMock.set).toHaveBeenCalledWith(
      'agent-presence:agent-1',
      JSON.stringify({ instanceId: 'i-1', connectionToken: 't-1' }),
      'PX',
      AGENT_PRESENCE_TTL_MS,
    );
  });

  it('writeAgentPresenceFenced evals one compare-and-write over the lease and the displaced set', async () => {
    redisMock.eval.mockResolvedValueOnce(2).mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const lease = { instanceId: 'i-1', connectionToken: 't-1', epoch: 1765843200000123 };
    expect(await writeAgentPresenceFenced('agent-1', lease)).toBe('created');
    expect(await writeAgentPresenceFenced('agent-1', lease)).toBe('refreshed');
    expect(await writeAgentPresenceFenced('agent-1', lease)).toBe('superseded');
    const [script, numKeys, key, displacedKey, value, token, epoch, ttl] = redisMock.eval.mock.calls[0]!;
    expect(typeof script).toBe('string'); // behaviour: agentPresenceScripts.integration.test.ts
    expect(numKeys).toBe(2);
    expect(key).toBe('agent-presence:agent-1');
    expect(displacedKey).toBe('agent-presence-displaced:agent-1');
    // The microsecond epoch reaches Redis exactly (the script never re-encodes it).
    expect(JSON.parse(value as string)).toEqual(lease);
    expect(token).toBe('t-1');
    expect(epoch).toBe('1765843200000123');
    expect(ttl).toBe(String(AGENT_PRESENCE_TTL_MS));
  });

  it('writeAgentPresenceFenced answers error (never throws) when Redis fails or is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    const lease = { instanceId: 'i-1', connectionToken: 't-1', epoch: 1 };
    await expect(writeAgentPresenceFenced('agent-1', lease)).resolves.toBe('error');
    vi.mocked(getRedis).mockReturnValueOnce(null as never);
    await expect(writeAgentPresenceFenced('agent-1', lease)).resolves.toBe('error');
    warn.mockRestore();
  });

  it('nextAgentPresenceEpoch: wall-clock microseconds, strictly increasing within the process', () => {
    const a = nextAgentPresenceEpoch(1_765_843_200_000);
    expect(a).toBeGreaterThanOrEqual(1_765_843_200_000_000);
    const b = nextAgentPresenceEpoch(1_765_843_200_000); // same millisecond
    const c = nextAgentPresenceEpoch(1_765_843_199_000); // the clock stepped back
    expect(b).toBe(a + 1);
    expect(c).toBe(b + 1);
    expect(nextAgentPresenceEpoch(1_765_843_300_000)).toBe(1_765_843_300_000_000);
    expect(Number.isSafeInteger(nextAgentPresenceEpoch())).toBe(true);
  });

  it('clearAgentPresence: cleared, not_owner, absent, displaced (a connection it displaced is still listed)', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    expect(await clearAgentPresence('agent-1', 't-1')).toBe('cleared');
    expect(await clearAgentPresence('agent-1', 't-2')).toBe('not_owner');
    expect(await clearAgentPresence('agent-1', 't-1')).toBe('absent');
    expect(await clearAgentPresence('agent-1', 't-1')).toBe('displaced');
    const [script, numKeys, key, displacedKey, token] = redisMock.eval.mock.calls[0]!;
    expect(script).toContain("redis.call('DEL', KEYS[1])");
    expect(numKeys).toBe(2);
    expect(key).toBe('agent-presence:agent-1');
    expect(displacedKey).toBe('agent-presence-displaced:agent-1');
    expect(token).toBe('t-1');
  });

  it('clearAgentPresence answers error when Redis fails, so a close leaves the offline flip to the detector', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    await expect(clearAgentPresence('agent-1', 't-1')).resolves.toBe('error');
    warn.mockRestore();
  });

  describe('createAgentPresenceHolder', () => {
    it('writes with the epoch fixed at creation on every renew; no epoch is taken from Redis', async () => {
      redisMock.eval.mockResolvedValueOnce(2).mockResolvedValue(1);
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1', 77);
      expect(holder.epoch).toBe(77);
      await expect(holder.renew()).resolves.toBe('created');
      await expect(holder.renew()).resolves.toBe('refreshed');
      expect(redisMock.eval).toHaveBeenCalledTimes(2);
      expect(JSON.parse(redisMock.eval.mock.calls[1]![4] as string)).toEqual({ instanceId: 'i-1', connectionToken: 't-1', epoch: 77 });
    });

    it('a failed write is retried at full rank on the next renew (no absent-only mode)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      redisMock.eval.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(2);
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1', 5);
      await expect(holder.renew()).resolves.toBe('error');
      await expect(holder.renew()).resolves.toBe('created');
      expect(redisMock.eval.mock.calls[1]![6]).toBe('5');
      expect(redisMock.eval.mock.calls[1]!.length).toBe(8); // value, token, epoch, TTL: no mode argument
      warn.mockRestore();
    });

    it('superseded is final: later renews answer superseded without asking Redis', async () => {
      redisMock.eval.mockResolvedValueOnce(0);
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1', 5);
      await expect(holder.renew()).resolves.toBe('superseded');
      await expect(holder.renew()).resolves.toBe('superseded');
      expect(redisMock.eval).toHaveBeenCalledTimes(1);
    });

    it('release() latches at once: a renew queued before it answers released and never writes', async () => {
      let finishWrite!: (v: number) => void;
      redisMock.eval
        .mockImplementationOnce(() => new Promise<number>((resolve) => { finishWrite = resolve; })) // write in flight
        .mockResolvedValueOnce(1); // clear
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1', 5);
      const inFlight = holder.renew();
      await vi.waitFor(() => expect(redisMock.eval).toHaveBeenCalledTimes(1));
      const queued = holder.renew();
      const releasing = holder.release();
      finishWrite(2);
      await expect(inFlight).resolves.toBe('created');
      await expect(queued).resolves.toBe('released');
      await expect(releasing).resolves.toBe('cleared');
      expect(redisMock.eval).toHaveBeenCalledTimes(2);
      expect(redisMock.eval.mock.calls[1]![0]).toContain("redis.call('DEL', KEYS[1])");
      await expect(holder.renew()).resolves.toBe('released');
      expect(redisMock.eval).toHaveBeenCalledTimes(2);
    });
  });

  it('no production module writes a lease unfenced: setAgentPresence is for tests and fixtures only', () => {
    const root = join(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__' && name !== 'node_modules') walk(path);
          continue;
        }
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name) || name.endsWith('.d.ts')) continue;
        const rel = relative(root, path);
        if (rel === join('services', 'agentPresence.ts')) continue;
        if (/\bsetAgentPresence\b/.test(readFileSync(path, 'utf8'))) offenders.push(rel);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it('readAgentPresence parses the lease and returns null on missing/corrupt', async () => {
    redisMock.get.mockResolvedValueOnce(JSON.stringify({ instanceId: 'i-1', connectionToken: 't-1' }));
    expect(await readAgentPresence('agent-1')).toEqual({ instanceId: 'i-1', connectionToken: 't-1' });
    redisMock.get.mockResolvedValueOnce(null);
    expect(await readAgentPresence('agent-1')).toBeNull();
    redisMock.get.mockResolvedValueOnce('{not json');
    expect(await readAgentPresence('agent-1')).toBeNull();
  });

  it('every helper is a safe no-op when Redis is unavailable', async () => {
    vi.mocked(getRedis).mockReturnValue(null as never);
    await expect(setAgentPresence('a', { instanceId: 'i', connectionToken: 't' })).resolves.toBeUndefined();
    await expect(writeAgentPresenceFenced('a', { instanceId: 'i', connectionToken: 't', epoch: 1 })).resolves.toBe('error');
    await expect(clearAgentPresence('a', 't')).resolves.toBe('error');
    await expect(readAgentPresence('a')).resolves.toBeNull();
  });

  it('helpers swallow Redis errors (log, never throw)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.set.mockRejectedValueOnce(new Error('boom'));
    await expect(setAgentPresence('a', { instanceId: 'i', connectionToken: 't' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  // #8318 §6.5: the reattach confirm must tell "no lease" from "cannot read".
  it('probeAgentPresence: present / absent / unavailable (no Redis, a throwing getRedis, a failed read)', async () => {
    redisMock.get.mockResolvedValueOnce(JSON.stringify({ instanceId: 'i', connectionToken: 't' }));
    await expect(probeAgentPresence('a')).resolves.toEqual({ present: true });
    expect(redisMock.get).toHaveBeenLastCalledWith('agent-presence:a');
    redisMock.get.mockResolvedValueOnce(null);
    await expect(probeAgentPresence('a')).resolves.toEqual({ present: false });
    redisMock.get.mockRejectedValueOnce(new Error('boom'));
    await expect(probeAgentPresence('a')).resolves.toEqual({ unavailable: true });
    vi.mocked(getRedis).mockReturnValueOnce(null as never);
    await expect(probeAgentPresence('a')).resolves.toEqual({ unavailable: true });
    vi.mocked(getRedis).mockImplementationOnce(() => { throw new Error('not initialised'); });
    await expect(probeAgentPresence('a')).resolves.toEqual({ unavailable: true });
  });

  // #4142 W2: the eviction producer routes many agents at once and must tell
  // "no lease" apart from "Redis could not answer".
  describe('readAgentPresenceBatch', () => {
    it('reads leases with MGET, mapping absent and malformed values to null', async () => {
      redisMock.mget.mockResolvedValueOnce([
        JSON.stringify({ instanceId: 'i-1', connectionToken: 't-1' }),
        null,
        'not json',
        JSON.stringify({ instanceId: 7 }),
      ]);

      const leases = await readAgentPresenceBatch(['a-1', 'a-2', 'a-3', 'a-4']);

      expect(redisMock.mget).toHaveBeenCalledWith(
        'agent-presence:a-1', 'agent-presence:a-2', 'agent-presence:a-3', 'agent-presence:a-4',
      );
      expect([...leases.entries()]).toEqual([
        ['a-1', { instanceId: 'i-1', connectionToken: 't-1' }],
        ['a-2', null],
        ['a-3', null],
        ['a-4', null],
      ]);
    });

    it('reads in chunks of PRESENCE_BATCH_READ_SIZE and de-duplicates ids', async () => {
      const ids = Array.from({ length: PRESENCE_BATCH_READ_SIZE + 3 }, (_, i) => `a-${i}`);
      redisMock.mget.mockImplementation(async (...keys: string[]) => keys.map(() => null));

      const leases = await readAgentPresenceBatch([...ids, 'a-0']);

      expect(redisMock.mget).toHaveBeenCalledTimes(2);
      expect(redisMock.mget.mock.calls[0]).toHaveLength(PRESENCE_BATCH_READ_SIZE);
      expect(redisMock.mget.mock.calls[1]).toHaveLength(3);
      expect(leases.size).toBe(ids.length);
    });

    it('throws when Redis fails: a failure is never collapsed into absence', async () => {
      redisMock.mget.mockRejectedValueOnce(new Error('redis down'));
      await expect(readAgentPresenceBatch(['a-1'])).rejects.toThrow('redis down');
    });

    it('throws when no Redis client is configured', async () => {
      vi.mocked(getRedis).mockReturnValue(null as never);
      await expect(readAgentPresenceBatch(['a-1'])).rejects.toThrow(/Redis/);
    });

    it('answers an empty map for no ids without touching Redis', async () => {
      await expect(readAgentPresenceBatch([])).resolves.toEqual(new Map());
      expect(redisMock.mget).not.toHaveBeenCalled();
    });
  });
});
