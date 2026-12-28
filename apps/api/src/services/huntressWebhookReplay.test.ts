import { describe, expect, it, vi } from 'vitest';
import { createWebhookReplayRedis } from '../__tests__/fixtures/webhookReplayRedis';
import {
  HUNTRESS_WEBHOOK_DEDUPE_TTL_SECONDS,
  huntressWebhookReplayKey,
  reserveHuntressWebhookMessage,
} from './huntressWebhookReplay';
import { HUNTRESS_WEBHOOK_REPLAY_WINDOW_SECONDS } from './huntressWebhookSignature';

const INTEGRATION_ID = '33333333-3333-4333-8333-333333333333';
const MSG_ID = 'msg_2pHuntressDelivery';

describe('huntress webhook replay reservation', () => {
  it('keeps a reservation at least as long as the signature replay window', () => {
    expect(HUNTRESS_WEBHOOK_DEDUPE_TTL_SECONDS).toBeGreaterThanOrEqual(HUNTRESS_WEBHOOK_REPLAY_WINDOW_SECONDS);
  });

  it('scopes the key to the integration and the webhook-id', () => {
    expect(huntressWebhookReplayKey(INTEGRATION_ID, MSG_ID)).toBe(`huntress:webhook:${INTEGRATION_ID}:${MSG_ID}`);
  });

  it('reserves the delivery with a holder token and the dedupe TTL', async () => {
    const { client } = createWebhookReplayRedis();
    const result = await reserveHuntressWebhookMessage(client, INTEGRATION_ID, MSG_ID);
    expect(result.status).toBe('reserved');
    expect(client.set).toHaveBeenCalledWith(
      huntressWebhookReplayKey(INTEGRATION_ID, MSG_ID),
      expect.stringMatching(/^[a-f0-9-]{36}$/),
      'EX',
      HUNTRESS_WEBHOOK_DEDUPE_TTL_SECONDS,
      'NX',
    );
  });

  it('reports a duplicate when the id is already reserved', async () => {
    const { client } = createWebhookReplayRedis();
    client.set.mockResolvedValue(null);
    expect(await reserveHuntressWebhookMessage(client, INTEGRATION_ID, MSG_ID)).toEqual({ status: 'duplicate' });
  });

  it('reports unavailable when there is no Redis client', async () => {
    expect(await reserveHuntressWebhookMessage(null, INTEGRATION_ID, MSG_ID)).toEqual({ status: 'unavailable' });
  });

  it('reports unavailable and logs a failed release after a connection error', async (context) => {
    const { client } = createWebhookReplayRedis();
    client.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    client.eval.mockRejectedValueOnce(new Error('ERR invalid argument supplied for fixture-key'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    context.onTestFinished(() => { warn.mockRestore(); });
    expect(await reserveHuntressWebhookMessage(client, INTEGRATION_ID, MSG_ID)).toEqual({ status: 'unavailable' });
    expect(warn).toHaveBeenCalledWith('[webhookReplay] Reservation release failed', 'ERR');
  });

  it('preserves a replacement holder when the original handler releases its reservation', async () => {
    const { client, store } = createWebhookReplayRedis();
    const result = await reserveHuntressWebhookMessage(client, INTEGRATION_ID, MSG_ID);
    if (result.status !== 'reserved') throw new Error('Expected a reserved delivery');
    const key = huntressWebhookReplayKey(INTEGRATION_ID, MSG_ID);
    store.set(key, 'replacement-holder');
    await result.release();
    expect(store.get(key)).toBe('replacement-holder');
  });
});
