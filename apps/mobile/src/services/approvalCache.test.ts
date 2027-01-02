import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPROVAL_CACHE_KEY,
  clearApprovalCache,
  clearApprovalCacheOrThrow,
  readCachedApprovals,
} from './approvalCache';
import { noteServerDate, resetServerClock } from './serverClock';

const secureStore = {
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
};
vi.mock('expo-secure-store', () => ({
  deleteItemAsync: (...a: unknown[]) => secureStore.deleteItemAsync(...a),
  getItemAsync: (...a: unknown[]) => secureStore.getItemAsync(...a),
}));

beforeEach(() => {
  secureStore.deleteItemAsync.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('clearApprovalCacheOrThrow', () => {
  it('deletes the approvals cache key', async () => {
    await clearApprovalCacheOrThrow();
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith(APPROVAL_CACHE_KEY);
  });

  it('propagates SecureStore errors (used on the security-teardown path)', async () => {
    secureStore.deleteItemAsync.mockRejectedValue(new Error('keychain locked'));
    await expect(clearApprovalCacheOrThrow()).rejects.toThrow('keychain locked');
  });
});

describe('clearApprovalCache (best-effort variant)', () => {
  it('swallows SecureStore errors for graceful-degradation callers', async () => {
    secureStore.deleteItemAsync.mockRejectedValue(new Error('keychain locked'));
    await expect(clearApprovalCache()).resolves.toBeUndefined();
  });
});

describe('readCachedApprovals', () => {
  afterEach(() => {
    resetServerClock();
    vi.useRealTimers();
  });
  const stored = (expiresAt: string) =>
    secureStore.getItemAsync.mockResolvedValue(JSON.stringify([{ id: 'a', expiresAt }]));
  const ids = async () => (await readCachedApprovals()).map((a) => a.id);

  it('measures the expiry with the clock of the server, not the one of the phone', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-16T12:00:00Z') });
    // The phone is ten minutes fast.
    noteServerDate('Fri, 16 Oct 2026 11:50:00 GMT');
    stored('2026-10-16T11:55:00Z');
    expect(await ids()).toEqual(['a']);
    // And ten minutes slow.
    noteServerDate('Fri, 16 Oct 2026 12:10:00 GMT');
    stored('2026-10-16T12:05:00Z');
    expect(await ids()).toEqual([]);
  });

  it('uses the clock of the phone as long as no server has answered', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-16T12:00:00Z') });
    stored('2026-10-16T12:01:00Z');
    expect(await ids()).toEqual(['a']);
    stored('2026-10-16T11:59:00Z');
    expect(await ids()).toEqual([]);
  });
});
