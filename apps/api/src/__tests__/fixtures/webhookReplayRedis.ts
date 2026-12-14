import { vi } from 'vitest';

/** A timed-out SET stays ahead of later commands on the same connection. */
export function createWebhookReplayRedis() {
  const store = new Map<string, string>();
  let pending: (() => void) | undefined;
  function flush() {
    pending?.();
    pending = undefined;
  }
  function reserve(key: string, value: string) {
    if (store.has(key)) return null;
    store.set(key, value);
    return 'OK' as const;
  }
  const set = vi.fn(async (key: string, value: string, _expiry: 'EX', _ttl: number, _condition: 'NX') => {
    flush();
    return reserve(key, value);
  });
  const client = {
    set,
    eval: vi.fn(async (_script: string, _count: number, key: string, token: string) => {
      flush();
      if (store.get(key) !== token) return 0;
      store.delete(key);
      return 1;
    }),
  };
  function timeOutNextReservation() {
    set.mockImplementationOnce(async (key, value) => {
      pending = () => { reserve(key, value); };
      throw new Error('Command timed out');
    });
  }
  return { store, client, flush, timeOutNextReservation };
}
