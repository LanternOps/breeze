import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ values: new Map<string, string>(), writes: 0, down: false }));
vi.mock('./redis', () => ({
  getRedis: () => ({
    set: async (key: string, value: string) => {
      if (store.down) throw new Error('redis down');
      store.writes += 1;
      store.values.set(key, value);
    },
    get: async (key: string) => {
      if (store.down) throw new Error('redis down');
      return store.values.get(key) ?? null;
    },
  }),
}));

import { DbPoolAcquireTimeoutError } from '../db/prologueDeadline';
import {
  noteAgentSignalRefused, noteRefusedAgentRequest, noteUnrecordedAgentMessage, readLastAgentSignalRefusal,
  resetAgentSignalRefusalsForTests,
} from './agentSignalRefusals';

const NOW = new Date('2026-12-29T09:24:00.000Z').getTime();
beforeEach(() => {
  store.values.clear();
  store.writes = 0;
  store.down = false;
  resetAgentSignalRefusalsForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the last agent signal that was turned away', () => {
  it('is read by another process, and a burst is one write', async () => {
    for (let i = 0; i < 1000; i += 1) noteAgentSignalRefused(NOW + i);
    expect(store.writes).toBe(1);
    resetAgentSignalRefusalsForTests(); // what the other process knows
    expect(await readLastAgentSignalRefusal(NOW + 60_000)).toBe(NOW);
  });

  it('is null when there was none, and never later than now', async () => {
    expect(await readLastAgentSignalRefusal(NOW)).toBeNull();
    noteAgentSignalRefused(NOW + 90_000); // a process whose clock is ahead
    expect(await readLastAgentSignalRefusal(NOW)).toBe(NOW);
  });

  it('without Redis, the refusals of this process still count and nothing throws', async () => {
    store.down = true;
    noteAgentSignalRefused(NOW);
    expect(await readLastAgentSignalRefusal(NOW + 1000)).toBe(NOW);
  });

  it('a request counts only when it is a heartbeat', async () => {
    noteRefusedAgentRequest('PUT', '/api/v1/agents/a1/software');
    noteRefusedAgentRequest('GET', '/api/v1/devices');
    expect(await readLastAgentSignalRefusal()).toBeNull();
    noteRefusedAgentRequest('POST', '/api/v1/agents/a1/heartbeat');
    expect(await readLastAgentSignalRefusal()).not.toBeNull();
  });

  it('a message counts only when no database connection came free', async () => {
    noteUnrecordedAgentMessage(new Error('bad frame'));
    expect(await readLastAgentSignalRefusal()).toBeNull();
    noteUnrecordedAgentMessage(new DbPoolAcquireTimeoutError({ contextLabel: 'agentWs.backupProgress', elapsedMs: 10_000, timeoutMs: 10_000 }));
    expect(await readLastAgentSignalRefusal()).not.toBeNull();
  });
});
