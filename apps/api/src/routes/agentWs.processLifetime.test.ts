import { afterEach, describe, expect, it, vi } from 'vitest';

// Scripts import the route tree (the partner group benchmark mounts the Devices
// list handler, which reaches this module). A module-level timer that holds a
// reference keeps such a script running after it has closed Redis and the pool.
describe('agent WebSocket route module timers', () => {
  const started: Array<{ timer: ReturnType<typeof setInterval>; createdAt: string }> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const { timer } of started.splice(0)) clearInterval(timer);
  });

  it('starts no interval at import that keeps the process alive', async () => {
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const timer = realSetInterval(...args);
      // The first source frame outside this test names the module that started it.
      const createdAt = new Error().stack?.split('\n')
        .find(frame => frame.includes('/src/') && !frame.includes('agentWs.processLifetime.test'))?.trim();
      started.push({ timer, createdAt: createdAt ?? 'unknown' });
      return timer;
    }) as typeof setInterval);
    vi.resetModules();

    await import('./agentWs');

    expect(started.length).toBeGreaterThan(0);
    expect(started.filter(({ timer }) => timer.hasRef()).map(({ createdAt }) => createdAt)).toEqual([]);
  }, 60_000);
});
