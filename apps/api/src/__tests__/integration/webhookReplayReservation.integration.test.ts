import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeRedis, getRedis } from '../../services/redis';
import { reserveWebhookDelivery } from '../../services/webhookReplayReservation';

describe.skipIf(!process.env.REDIS_URL)('webhook replay reservation ownership in Redis', () => {
  afterAll(async () => { await closeRedis(); });

  it('releases its own reservation and preserves the next holder', async () => {
    const client = getRedis()!;
    const key = `test:webhook-replay:${randomUUID()}`;
    try {
      const first = await reserveWebhookDelivery(client, key, 60);
      if (first.status !== 'reserved') throw new Error('Expected the first holder');
      await first.release();
      expect(await client.exists(key)).toBe(0);

      const next = await reserveWebhookDelivery(client, key, 60);
      if (next.status !== 'reserved') throw new Error('Expected the next holder');
      const nextToken = await client.get(key);
      expect(nextToken).toBeTruthy();
      await first.release();
      expect(await client.get(key)).toBe(nextToken);
    } finally {
      await client.del(key);
    }
  });
});
