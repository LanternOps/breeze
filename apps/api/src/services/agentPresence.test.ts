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
  acceptAgentSocket,
  AGENT_PRESENCE_EPOCH_WAIT_MS,
  fixAgentPresenceEpoch,
  probeAgentPresence,
  PRESENCE_BATCH_READ_SIZE,
  readAgentPresence,
  readAgentPresenceBatch,
  releaseAgentPresence,
  setAgentPresence,
  takeAgentDisconnectFence,
  writeAgentPresenceFenced,
  type AgentPresenceIdentity,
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
    for (let i = 0; i < 5; i += 1) await writeAgentPresenceFenced(`agent-${i}`, 'i', { connectionToken: 't', acceptedAt: 0, epoch: 1 });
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

  const socket = (over: Partial<AgentPresenceIdentity> = {}): AgentPresenceIdentity =>
    ({ connectionToken: 't-1', acceptedAt: performance.now(), epoch: 1765843200000123, ...over });

  it('acceptAgentSocket: no I/O, a fresh token, the monotonic clock, no epoch yet', () => {
    const a = acceptAgentSocket();
    const b = acceptAgentSocket();
    expect(a.connectionToken).not.toBe(b.connectionToken);
    expect(b.acceptedAt).toBeGreaterThanOrEqual(a.acceptedAt);
    expect(a.epoch).toBeNull();
    expect(redisMock.eval).not.toHaveBeenCalled();
  });

  it('fixAgentPresenceEpoch takes the epoch Redis hands out, from one fleet-wide key', async () => {
    redisMock.eval.mockResolvedValueOnce(1765843200000123);
    const s = acceptAgentSocket();
    await fixAgentPresenceEpoch(s);
    expect(s.epoch).toBe(1765843200000123);
    expect(redisMock.eval.mock.calls[0]!.slice(1)).toEqual([1, 'agent-presence-epoch']);
  });

  it('fixAgentPresenceEpoch never delays a connect past its bound, and a late answer is ignored', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let answer!: (v: number) => void;
      redisMock.eval.mockImplementationOnce(() => new Promise<number>((resolve) => { answer = resolve; }));
      const s = acceptAgentSocket();
      let settled = false;
      const fixed = fixAgentPresenceEpoch(s).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(AGENT_PRESENCE_EPOCH_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await fixed;
      answer(42);
      await Promise.resolve();
      expect(s.epoch).toBeNull();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('fixAgentPresenceEpoch ignores an answer older than its bound even when it beats the timer (an event-loop stall)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockResolvedValueOnce(42);
    const s = { ...acceptAgentSocket(), acceptedAt: performance.now() - AGENT_PRESENCE_EPOCH_WAIT_MS - 100 };
    await fixAgentPresenceEpoch(s);
    expect(s.epoch).toBeNull();
    warn.mockRestore();
  });

  it('fixAgentPresenceEpoch leaves the epoch unknown when Redis fails or is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    const s = acceptAgentSocket();
    await expect(fixAgentPresenceEpoch(s)).resolves.toBeUndefined();
    vi.mocked(getRedis).mockReturnValueOnce(null as never);
    await expect(fixAgentPresenceEpoch(s)).resolves.toBeUndefined();
    expect(s.epoch).toBeNull();
    warn.mockRestore();
  });

  it('takeAgentDisconnectFence takes its value from the same script and key as a socket accept (#13656 W2c)', async () => {
    redisMock.eval.mockResolvedValue(1765843200000124);
    await fixAgentPresenceEpoch(acceptAgentSocket());
    expect(await takeAgentDisconnectFence()).toBe(1765843200000124);
    expect(redisMock.eval.mock.calls[1]).toEqual(redisMock.eval.mock.calls[0]);
  });

  it('takeAgentDisconnectFence answers null, in bounded time, when Redis does not', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('OOM command not allowed'));
    expect(await takeAgentDisconnectFence()).toBeNull();
    vi.mocked(getRedis).mockReturnValueOnce(null as never);
    expect(await takeAgentDisconnectFence()).toBeNull();
    vi.useFakeTimers();
    try {
      redisMock.eval.mockReturnValueOnce(new Promise(() => {}));
      let fence: number | null | undefined;
      void takeAgentDisconnectFence().then((value) => { fence = value; });
      await vi.advanceTimersByTimeAsync(AGENT_PRESENCE_EPOCH_WAIT_MS);
      expect(fence).toBeNull();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  // What the scripts do is tested on real Redis: agentPresenceLifecycle.integration.test.ts.
  it('writeAgentPresenceFenced maps the script answers and adopts the epoch', async () => {
    redisMock.eval
      .mockResolvedValueOnce([2, 1765843200000123, 77]).mockResolvedValueOnce([1, 1765843200000123, 77])
      .mockResolvedValueOnce([0, 1765843200000123, 0]);
    const s = socket({ epoch: null });
    expect(await writeAgentPresenceFenced('agent-1', 'i-1', s)).toEqual({ result: 'created', since: 77 });
    expect(s.epoch).toBe(1765843200000123);
    expect(await writeAgentPresenceFenced('agent-1', 'i-1', s)).toEqual({ result: 'refreshed', since: 77 });
    expect(await writeAgentPresenceFenced('agent-1', 'i-1', s)).toEqual({ result: 'superseded' });
    const [first, second] = redisMock.eval.mock.calls;
    expect(first!.slice(1, 7)).toEqual([2, 'agent-presence:agent-1', 'agent-presence-epoch', 'i-1', 't-1', '']);
    expect(Number(first![7])).toBeGreaterThanOrEqual(0);
    expect(first![8]).toBe(String(AGENT_PRESENCE_TTL_MS));
    // The microsecond epoch reaches Redis exactly.
    expect(second![6]).toBe('1765843200000123');
  });

  it('writeAgentPresenceFenced and releaseAgentPresence answer error (never throw) when Redis fails or is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    await expect(writeAgentPresenceFenced('agent-1', 'i-1', socket())).resolves.toEqual({ result: 'error' });
    redisMock.eval.mockRejectedValueOnce(new Error('boom'));
    await expect(releaseAgentPresence('agent-1', socket())).resolves.toBe('error');
    vi.mocked(getRedis).mockReturnValue(null as never);
    await expect(writeAgentPresenceFenced('agent-1', 'i-1', socket())).resolves.toEqual({ result: 'error' });
    await expect(releaseAgentPresence('agent-1', socket())).resolves.toBe('error');
    warn.mockRestore();
  });

  it('releaseAgentPresence: released or superseded; an unknown epoch is sent as unknown', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await releaseAgentPresence('agent-1', socket())).toBe('released');
    expect(await releaseAgentPresence('agent-1', socket({ epoch: null }))).toBe('superseded');
    expect(redisMock.eval.mock.calls[0]!.slice(1)).toEqual([1, 'agent-presence:agent-1', 't-1', '1765843200000123']);
    expect(redisMock.eval.mock.calls[1]!.slice(1)).toEqual([1, 'agent-presence:agent-1', 't-1', '']);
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
