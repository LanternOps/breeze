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
  AGENT_PRESENCE_EPOCH_TTL_MS,
  AGENT_PRESENCE_TTL_MS,
  clearAgentPresence,
  createAgentPresenceHolder,
  probeAgentPresence,
  PRESENCE_BATCH_READ_SIZE,
  readAgentPresence,
  readAgentPresenceBatch,
  setAgentPresence,
  takeAgentPresenceEpoch,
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

  it('writeAgentPresenceFenced evals one compare-and-write over the lease and the epoch counter', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    const lease = { instanceId: 'i-1', connectionToken: 't-1', epoch: 4 };
    expect(await writeAgentPresenceFenced('agent-1', lease)).toBe('written');
    expect(await writeAgentPresenceFenced('agent-1', lease)).toBe('superseded');
    expect(await writeAgentPresenceFenced('agent-1', lease, 'absent')).toBe('deferred');
    expect(redisMock.eval.mock.calls[2]![9]).toBe('absent');
    const [script, numKeys, key, epochKey, value, token, epoch, ttl, epochTtl, mode] = redisMock.eval.mock.calls[0]!;
    expect(mode).toBe('newer');
    expect(typeof script).toBe('string'); // behaviour: agentPresenceFencing.integration.test.ts
    expect(numKeys).toBe(2);
    expect(key).toBe('agent-presence:agent-1');
    expect(epochKey).toBe('agent-presence-epoch:agent-1');
    expect(JSON.parse(value as string)).toEqual(lease);
    expect(token).toBe('t-1');
    expect(epoch).toBe('4');
    expect(ttl).toBe(String(AGENT_PRESENCE_TTL_MS));
    expect(epochTtl).toBe(String(AGENT_PRESENCE_EPOCH_TTL_MS));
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

  it('takeAgentPresenceEpoch INCRs the counter (raised past a held lease) and answers null on failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockResolvedValueOnce(3).mockRejectedValueOnce(new Error('boom'));
    await expect(takeAgentPresenceEpoch('agent-1')).resolves.toBe(3);
    const [script, numKeys, epochKey, key, ttl] = redisMock.eval.mock.calls[0]!;
    expect(script).toContain("redis.call('INCR', KEYS[1])");
    expect(numKeys).toBe(2);
    expect(epochKey).toBe('agent-presence-epoch:agent-1');
    expect(key).toBe('agent-presence:agent-1');
    expect(ttl).toBe(String(AGENT_PRESENCE_EPOCH_TTL_MS));
    await expect(takeAgentPresenceEpoch('agent-1')).resolves.toBeNull();
    warn.mockRestore();
  });

  it('clearAgentPresence deletes only when the token matches and says whose lease it was', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    expect(await clearAgentPresence('agent-1', 't-1')).toBe('cleared');
    expect(await clearAgentPresence('agent-1', 't-2')).toBe('not_owner');
    expect(await clearAgentPresence('agent-1', 't-1')).toBe('absent');
    expect(redisMock.eval.mock.calls[0]![0]).toContain("redis.call('DEL', KEYS[1])");
  });

  it('clearAgentPresence answers error when Redis fails, so a close leaves the offline flip to the detector', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    await expect(clearAgentPresence('agent-1', 't-1')).resolves.toBe('error');
    warn.mockRestore();
  });

  describe('createAgentPresenceHolder', () => {
    it('takes the epoch once, then writes with it on every renew', async () => {
      redisMock.eval.mockResolvedValueOnce(9).mockResolvedValue(1);
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1');
      expect(holder.epoch).toBeNull();
      await expect(holder.renew()).resolves.toBe('written');
      await expect(holder.renew()).resolves.toBe('written');
      expect(holder.epoch).toBe(9);
      expect(redisMock.eval).toHaveBeenCalledTimes(3);
      expect(JSON.parse(redisMock.eval.mock.calls[2]![4] as string)).toEqual({ instanceId: 'i-1', connectionToken: 't-1', epoch: 9 });
    });

    it('retries the epoch on the next renew; a late epoch writes absent-only until its first write lands', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      redisMock.eval
        .mockRejectedValueOnce(new Error('boom')) // epoch at open
        .mockResolvedValueOnce(2) // epoch at the next renew
        .mockResolvedValueOnce(2) // absent-only write: deferred
        .mockResolvedValueOnce(1) // absent-only write: written
        .mockResolvedValueOnce(1); // normal write
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1');
      await expect(holder.renew()).resolves.toBe('error');
      expect(holder.epoch).toBeNull();
      await expect(holder.renew()).resolves.toBe('deferred');
      expect(holder.epoch).toBe(2);
      await expect(holder.renew()).resolves.toBe('written');
      await expect(holder.renew()).resolves.toBe('written');
      expect(redisMock.eval.mock.calls.map((c) => c[9])).toEqual([undefined, undefined, 'absent', 'absent', 'newer']);
      warn.mockRestore();
    });

    it('an epoch taken at open writes in newer mode from the start', async () => {
      redisMock.eval.mockResolvedValueOnce(5).mockResolvedValue(1);
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1');
      await expect(holder.renew()).resolves.toBe('written');
      expect(redisMock.eval.mock.calls[1]![9]).toBe('newer');
    });

    it('runs calls in order: a release waits for a write in flight, and nothing is written after it', async () => {
      let finishWrite!: (v: number) => void;
      redisMock.eval
        .mockResolvedValueOnce(1) // epoch
        .mockImplementationOnce(() => new Promise<number>((resolve) => { finishWrite = resolve; })) // write
        .mockResolvedValueOnce(1); // clear
      const holder = createAgentPresenceHolder('agent-1', 'i-1', 't-1');
      const renewing = holder.renew();
      const releasing = holder.release();
      await vi.waitFor(() => expect(redisMock.eval).toHaveBeenCalledTimes(2));
      finishWrite(1);
      await expect(renewing).resolves.toBe('written');
      await expect(releasing).resolves.toBe('cleared');
      expect(redisMock.eval.mock.calls[2]![0]).toContain("redis.call('DEL', KEYS[1])");
      await expect(holder.renew()).resolves.toBe('released');
      expect(redisMock.eval).toHaveBeenCalledTimes(3);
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
    await expect(takeAgentPresenceEpoch('a')).resolves.toBeNull();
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
