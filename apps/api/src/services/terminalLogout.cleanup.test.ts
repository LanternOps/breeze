import { beforeEach, describe, expect, it, vi } from 'vitest';

const { revokeAllUserTokens, revokeRefreshTokenJti, clearPermissionCache } = vi.hoisted(() => ({
  revokeAllUserTokens: vi.fn(async (_userId: string) => undefined),
  revokeRefreshTokenJti: vi.fn(async (_jti: string) => undefined),
  clearPermissionCache: vi.fn(async (_userId?: string) => undefined),
}));

vi.mock('./tokenRevocation', () => ({ revokeAllUserTokens, revokeRefreshTokenJti }));
vi.mock('./permissions', () => ({ clearPermissionCache }));
vi.mock('./authBrowserTransition', () => ({
  AuthIssuanceCapabilityError: class extends Error {},
  completeTerminalLogout: vi.fn(),
  isTerminalLogoutPending: vi.fn(),
  withTerminalLogoutTransition: vi.fn(),
}));
vi.mock('./authLifecycle', () => ({ advanceUserEpochs: vi.fn(), revokeAllRefreshFamilies: vi.fn(), revokeRefreshFamilyById: vi.fn() }));
vi.mock('./pendingEmailCancellation', () => ({ cancelPendingEmailChange: vi.fn() }));
vi.mock('./refreshTokenFamily', () => ({ classifyRefreshTokenAuthority: vi.fn() }));
vi.mock('./jwt', () => ({ verifyToken: vi.fn() }));

import { terminalLogoutCleanup } from './terminalLogout';

describe('terminal logout cleanup after commit', () => {
  beforeEach(() => vi.clearAllMocks());

  it('advances each signed-out user\'s permission version, so work queued under the old authority is refused', async () => {
    await terminalLogoutCleanup({ userIds: ['u-1', 'u-2'], refreshJti: 'jti-1' });

    expect(revokeAllUserTokens.mock.calls.map(([id]) => id)).toEqual(['u-1', 'u-2']);
    expect(clearPermissionCache.mock.calls.map(([id]) => id)).toEqual(['u-1', 'u-2']);
    expect(revokeRefreshTokenJti).toHaveBeenCalledWith('jti-1');
  });

  it('still runs every step when one fails, and reports the failure', async () => {
    clearPermissionCache.mockRejectedValueOnce(new Error('redis down'));
    await expect(terminalLogoutCleanup({ userIds: ['u-1', 'u-2'], refreshJti: null })).rejects.toBeInstanceOf(AggregateError);
    expect(clearPermissionCache).toHaveBeenCalledTimes(2);
    expect(revokeAllUserTokens).toHaveBeenCalledTimes(2);
  });
});
