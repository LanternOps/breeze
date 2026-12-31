/** The event streams of earlier versions are removed; nothing else is (services/eventStreamCleanup.ts). */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getEventBus } from '../../services/eventBus';
import { removeEventStreams } from '../../services/eventStreamCleanup';
import { getTestRedis } from './setup';

const stream = () => `breeze:events:${randomUUID()}`;

describe('event streams of earlier versions', () => {
  it('are removed in steps, and other keys stay', async () => {
    const redis = getTestRedis();
    const streams = Array.from({ length: 45 }, stream);
    for (const key of streams) await redis.xadd(key, '*', 'event', '{}');
    // Same prefix but not a stream of an organization, a stream of a queue, and a plain key.
    const kept = ['breeze:events:live-something', `bull:test-${randomUUID()}:events`, stream()];
    await redis.xadd(kept[0]!, '*', 'event', '{}');
    await redis.xadd(kept[1]!, '*', 'event', '{}');
    await redis.set(kept[2]!, 'not a stream');

    // A bounded run stops early; the next one takes the rest.
    const first = await removeEventStreams(redis, { maxKeys: 20, pauseMs: 0 });
    expect(first).toEqual({ removed: 20, complete: false });
    const second = await removeEventStreams(redis, { pauseMs: 0 });
    expect(second).toEqual({ removed: 25, complete: true });
    expect(await redis.exists(...streams)).toBe(0);
    expect(await redis.exists(...kept)).toBe(3);
    // A process of the earlier version writes once more; the next day takes it.
    await redis.xadd(streams[0]!, 'MAXLEN', '~', '10000', '*', 'event', '{}');
    expect(await removeEventStreams(redis, { pauseMs: 0 })).toEqual({ removed: 1, complete: true });
    await redis.del(...kept);
  });

  it('are not written any more', async () => {
    const orgId = randomUUID();
    await getEventBus().publish('device.online', orgId, { deviceId: randomUUID() }, 'test');
    expect(await getTestRedis().exists(`breeze:events:${orgId}`)).toBe(0);
  });
});
