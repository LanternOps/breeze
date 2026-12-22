import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('Command timed out');
    redis.get.mockRejectedValue(error);
    redis.getdel.mockRejectedValue(error);
    redis.eval.mockRejectedValue(error);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('returns a missing download handle after one consume attempt', async () => {
    await expect(consumeDownloadHandle('dlh_example')).resolves.toBeNull();
    expect(redis.getdel).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[downloadHandle] Redis consume failed', 'Command timed out');
  });

  it('returns missing OIDC state after one consume attempt', async () => {
    await expect(consumePortalOidcState('example-state', 'example-cookie')).resolves.toBeNull();
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] OIDC state consume failed', 'Command timed out');
  });

  it('returns a missing proof run after one lookup', async () => {
    await expect(peekPortalEntraProofRun('example-run')).resolves.toBeNull();
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] Entra proof run lookup failed', 'Command timed out');
  });

  it('returns a missing proof run after one consume attempt', async () => {
    await expect(consumePortalEntraProofRunByHash('a'.repeat(64))).resolves.toBeNull();
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] Entra proof run consume failed', 'Command timed out');
  });

  it('logs the Redis error category when a server reply carries command arguments', async () => {
    redis.getdel.mockRejectedValueOnce(new Error("NOPERM access denied to key 'download-handle:dlh_example'"));
    await expect(consumeDownloadHandle('dlh_example')).resolves.toBeNull();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[downloadHandle] Redis consume failed', 'NOPERM');
  });
});
