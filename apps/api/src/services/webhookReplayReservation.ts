import { randomUUID } from 'node:crypto';
import { warnRedisStoreError } from './redisStoreWarning';

export interface WebhookReplayRedis {
  set(key: string, value: string, expiry: 'EX', ttl: number, condition: 'NX'): Promise<'OK' | null>;
  eval(script: string, keyCount: number, key: string, value: string): Promise<unknown>;
}

type WebhookReservation =
  | { status: 'reserved'; release(): Promise<void> }
  | { status: 'duplicate' }
  | { status: 'unavailable' };

const RELEASE_IF_OWNER = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

export async function reserveWebhookDelivery(
  redis: WebhookReplayRedis | null,
  key: string,
  ttlSeconds: number,
): Promise<WebhookReservation> {
  if (!redis) return { status: 'unavailable' };
  const token = randomUUID();
  const release = async () => {
    try {
      await redis.eval(RELEASE_IF_OWNER, 1, key, token);
    } catch (error) {
      warnRedisStoreError('[webhookReplay] Reservation release failed', error);
    }
  };
  try {
    const result = await redis.set(key, token, 'EX', ttlSeconds, 'NX');
    return result === 'OK' ? { status: 'reserved', release } : { status: 'duplicate' };
  } catch (error) {
    // Redis may still apply SET. Queue the release behind it on the same client;
    // the answer to the provider does not wait for it.
    void release();
    warnRedisStoreError('[webhookReplay] Reservation failed', error);
    return { status: 'unavailable' };
  }
}
