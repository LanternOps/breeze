import { beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeDownloadHandle } from './downloadHandle';
import { consumePortalOidcState } from './portalOidc/stateStore';
import { consumePortalEntraProofRunByHash, peekPortalEntraProofRun } from './portalOidc/proofRunStore';

const redis = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<string | null>>(),
  getdel: vi.fn<(key: string) => Promise<string | null>>(),
  eval: vi.fn<(script: string, keyCount: number, key: string) => Promise<unknown>>(),
}));

vi.mock('./redis', () => ({ getRedis: () => redis }));
vi.mock('../routes/portal/schemas', async (importOriginal) => ({
  ...await importOriginal<typeof import('../routes/portal/schemas')>(),
  PORTAL_USE_REDIS: true,
}));

describe('transient Redis reads during a store outage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const error = new Error('Command timed out');
    redis.get.mockRejectedValue(error);
    redis.getdel.mockRejectedValue(error);
    redis.eval.mockRejectedValue(error);
  });

  it('returns a missing download handle after one consume attempt', async () => {
    await expect(consumeDownloadHandle('dlh_example')).resolves.toBeNull();
    expect(redis.getdel).toHaveBeenCalledTimes(1);
  });

  it('returns missing OIDC state after one consume attempt', async () => {
    await expect(consumePortalOidcState('example-state', 'example-cookie')).resolves.toBeNull();
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it('returns a missing proof run after one lookup', async () => {
    await expect(peekPortalEntraProofRun('example-run')).resolves.toBeNull();
    expect(redis.get).toHaveBeenCalledTimes(1);
  });

  it('returns a missing proof run after one consume attempt', async () => {
    await expect(consumePortalEntraProofRunByHash('a'.repeat(64))).resolves.toBeNull();
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });
});
