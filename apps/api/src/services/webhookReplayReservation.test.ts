import { describe, expect, it, vi } from 'vitest';
import { reserveWebhookDelivery } from './webhookReplayReservation';

describe('reserveWebhookDelivery', () => {
  it('answers unavailable without waiting for the queued release', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evalCalls: unknown[][] = [];
    const redis = {
      set: vi.fn().mockRejectedValue(new Error('Command timed out')),
      // The release stays queued behind the reservation and never settles here.
      eval: vi.fn((...args: unknown[]) => {
        evalCalls.push(args);
        return new Promise<unknown>(() => {});
      }),
    };

    const outcome = await Promise.race([
      reserveWebhookDelivery(redis, 'webhook:test', 60),
      new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 250)),
    ]);

    expect(outcome).toEqual({ status: 'unavailable' });
    expect(evalCalls).toHaveLength(1);
    const token = redis.set.mock.calls[0]?.[1];
    expect(evalCalls[0]?.[2]).toBe('webhook:test');
    expect(evalCalls[0]?.[3]).toBe(token);
  });
});
