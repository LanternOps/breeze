import { beforeEach, describe, expect, it, vi } from 'vitest';

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => sentry);
vi.mock('./auth', () => ({ storeToken: vi.fn(async () => undefined) }));
vi.mock('./sessionGeneration', () => ({
  currentSessionGeneration: () => 1,
  commitIfCurrent: async (_g: number, fn: () => Promise<unknown>) => fn(),
}));

import { createDetailedTokenRefresher, subscribeRefreshed } from './tokenRefresh';

class ApiError extends Error {
  constructor(message: string, public statusCode?: number, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

beforeEach(() => {
  sentry.captureMessage.mockClear();
});

describe('token refresh failure report (#13507)', () => {
  it.each([
    ['no_verdict', new ApiError('Service temporarily unavailable', 503)],
    ['no_verdict', new TypeError('Network request failed')],
    ['refused', new ApiError('Invalid refresh token', 401)],
  ])('is tagged with the verdict (%s)', async (verdict, error) => {
    const refresh = createDetailedTokenRefresher(async () => { throw error; });
    await refresh();
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0]![1]).toMatchObject({
      tags: { area: 'token-refresh', verdict },
    });
  });
});

describe('subscribeRefreshed (#13507)', () => {
  it('tells listeners about every refreshed token, and only that', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRefreshed(listener);
    let fail = true;
    const refresh = createDetailedTokenRefresher(async () => {
      if (fail) throw new ApiError('down', 503);
      return { token: 'fresh' };
    });
    expect((await refresh()).kind).toBe('no_verdict');
    expect(listener).not.toHaveBeenCalled();
    fail = false;
    expect((await refresh()).kind).toBe('refreshed');
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await refresh();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a throwing listener does not break the refresh', async () => {
    const unsubscribe = subscribeRefreshed(() => { throw new Error('listener bug'); });
    const refresh = createDetailedTokenRefresher(async () => ({ token: 'fresh' }));
    await expect(refresh()).resolves.toEqual({ kind: 'refreshed', token: 'fresh' });
    unsubscribe();
  });
});
