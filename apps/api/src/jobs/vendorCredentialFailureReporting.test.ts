import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// BREEZE-51: each vendor sync worker skipped the Sentry capture for a rejected
// credential in its OWN `failed` listener, but attachWorkerObservability adds a
// second listener that still sent it, once per scheduled run. These tests emit
// `failed` on the worker each module really starts, with the real shared
// observability attached, so a dropped option shows up here.
const h = vi.hoisted(() => ({ workers: [] as import('node:events').EventEmitter[], capture: vi.fn() }));

vi.mock('bullmq', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    Queue: class {
      add = vi.fn(async () => ({ id: 'job-1' }));
      getJob = vi.fn(async () => null);
      getRepeatableJobs = vi.fn(async () => []);
      removeRepeatableByKey = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    },
    Worker: class extends Emitter {
      processFn = async () => undefined;
      close = vi.fn(async () => undefined);
      constructor() { super(); h.workers.push(this); }
    },
    Job: class {},
    UnrecoverableError: class extends Error {},
  };
});
vi.mock('../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/redis')>()),
  getBullMQConnection: vi.fn(() => ({})),
}));
vi.mock('../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sentry')>()),
  captureException: h.capture,
}));

import { initializeBackupProviderSyncJob } from './backupProviderSync';
import { initializeEdrProviderSyncJob } from './edrProviderSync';
import { initializeHuntressSyncJob } from './huntressSync';

describe('a rejected vendor credential is not sent to Sentry', () => {
  beforeEach(() => {
    h.workers.length = 0;
    h.capture.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each([
    ['huntress', initializeHuntressSyncJob, 'Huntress API request failed (401 Unauthorized): {"error":"Not authorized"}'],
    ['backup provider', initializeBackupProviderSyncJob, '[backup-provider-reauth] credentials rejected'],
    ['EDR provider', initializeEdrProviderSyncJob, '[edr-provider-reauth] credentials rejected'],
  ])('%s', async (_name, initialize, credentialMessage) => {
    await initialize();
    expect(h.workers).toHaveLength(1);
    const worker = h.workers[0] as EventEmitter;
    const job = { id: 'job-1', name: 'sync-integration', attemptsMade: 1, opts: { attempts: 3 } };

    worker.emit('failed', job, new Error(credentialMessage));
    expect(h.capture).not.toHaveBeenCalled();

    // Any other failure of the same worker is still reported.
    worker.emit('failed', job, new Error('connection terminated'));
    expect(h.capture).toHaveBeenCalled();
  });
});
