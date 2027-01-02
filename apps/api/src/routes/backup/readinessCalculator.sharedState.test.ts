import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const publishEventMock = vi.fn(async (..._args: unknown[]) => 'event-id');
vi.mock('../../services/eventBus', () => ({ publishEvent: (...a: unknown[]) => publishEventMock(...a) }));
vi.mock('../../services/bareMetalReadinessEvidence', () => ({ loadBareMetalEvidence: vi.fn() }));
const evalMock = vi.fn();
vi.mock('../../services/redis', () => ({ getRedis: () => ({ eval: evalMock }) }));

import { __runInDbContextForTests } from '../../db';
import { recomputeRecoveryReadinessForDevice } from './readinessCalculator';

// No verification history scores 0, which is low: every call is a candidate emit.
let n = 0;
const ids = () => ({ org: `shared-org-${++n}`, dev: `shared-dev-${n}` });
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('readiness low event with Redis-backed state', () => {
  beforeEach(() => {
    publishEventMock.mockClear();
    evalMock.mockReset();
    evalMock.mockResolvedValue(1);
    vi.stubEnv('NODE_ENV', 'staging');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6399');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('with no context held, the event is published by the time the recompute resolves', async () => {
    // A slow Redis: a recompute that did not wait for the step would resolve first.
    evalMock.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve(1), 30); }));
    const { org, dev } = ids();
    await recomputeRecoveryReadinessForDevice(org, dev);
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('does not publish when Redis says the device was already low', async () => {
    evalMock.mockResolvedValue(0);
    const { org, dev } = ids();
    await recomputeRecoveryReadinessForDevice(org, dev);
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('with a context held, no Redis call and no publish before the context ends', async () => {
    const { org, dev } = ids();
    await __runInDbContextForTests(async () => {
      await recomputeRecoveryReadinessForDevice(org, dev);
      // The recompute has returned: Redis and the bus are not touched in the context's turn.
      expect(evalMock).not.toHaveBeenCalled();
      expect(publishEventMock).not.toHaveBeenCalled();
    });
    await flush();
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('Redis failing never throws out of the recompute and still decides from the previous score', async () => {
    evalMock.mockRejectedValue(new Error('Command timed out'));
    const { org, dev } = ids();
    await expect(recomputeRecoveryReadinessForDevice(org, dev)).resolves.toBeTruthy();
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('with Redis not configured: memory, inline, no Redis call', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const { org, dev } = ids();
    await recomputeRecoveryReadinessForDevice(org, dev);
    expect(evalMock).not.toHaveBeenCalled();
    expect(publishEventMock).toHaveBeenCalledTimes(1);
    await recomputeRecoveryReadinessForDevice(org, dev);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });
});
