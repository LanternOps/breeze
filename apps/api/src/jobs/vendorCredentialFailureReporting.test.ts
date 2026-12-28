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

import { DnsProviderHttpError } from '../services/dnsProviders/http';
import { Pax8ApiError } from '../services/pax8Client';
import { SentinelOneHttpError } from '../services/sentinelOne/client';
import { TdSynnexSftpError } from '../services/tdSynnexSftpSync';
import { initializeBackupProviderSyncJob } from './backupProviderSync';
import { initializeDnsSyncJob } from './dnsSyncJob';
import { initializeEdrProviderSyncJob } from './edrProviderSync';
import { initializeHuntressSyncJob } from './huntressSync';
import { initializePax8SyncWorkers } from './pax8SyncWorker';
import { initializeS1SyncJob } from './s1Sync';
import { initializeTdSynnexSftpWorkers } from './tdSynnexSftpSyncWorker';

describe('a rejected vendor credential is not sent to Sentry', () => {
  beforeEach(() => {
    h.workers.length = 0;
    h.capture.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each<[string, () => Promise<void>, Error, Error]>([
    ['huntress', initializeHuntressSyncJob,
      new Error('Huntress API request failed (401 Unauthorized): {"error":"Not authorized"}'),
      new Error('Huntress API request failed (500 Internal Server Error): {}')],
    ['backup provider', initializeBackupProviderSyncJob,
      new Error('[backup-provider-reauth] credentials rejected'), new Error('connection terminated')],
    ['EDR provider', initializeEdrProviderSyncJob,
      new Error('[edr-provider-reauth] credentials rejected'), new Error('connection terminated')],
    ['DNS filter (401)', initializeDnsSyncJob,
      new DnsProviderHttpError(401, 'Unauthorized', ''), new DnsProviderHttpError(500, 'Internal Server Error', '')],
    ['DNS filter (403)', initializeDnsSyncJob,
      new DnsProviderHttpError(403, 'Forbidden', ''), new DnsProviderHttpError(404, 'Not Found', '')],
    ['SentinelOne (401)', initializeS1SyncJob,
      new SentinelOneHttpError('GET', '/agents', 401, ''), new SentinelOneHttpError('GET', '/agents', 500, '')],
    ['SentinelOne (403)', initializeS1SyncJob,
      new SentinelOneHttpError('GET', '/agents', 403, ''), new Error('SentinelOne integration is missing a decryptable API token')],
    ['Pax8 (401)', initializePax8SyncWorkers,
      new Pax8ApiError('Pax8 token request returned 401', 401), new Pax8ApiError('Pax8 API returned 500', 500)],
    ['Pax8 (403)', initializePax8SyncWorkers,
      new Pax8ApiError('Pax8 API returned 403', 403), new Pax8ApiError('Pax8 token response did not include an access token')],
    ['TD SYNNEX', initializeTdSynnexSftpWorkers,
      new TdSynnexSftpError('TD SYNNEX rejected the SFTP username or password', 'SFTP_AUTH_FAILED'),
      new TdSynnexSftpError('refused', 'SFTP_HOST_KEY_MISMATCH')],
  ])('%s', async (_name, initialize, rejectedCredential, otherFailure) => {
    await initialize();
    expect(h.workers).toHaveLength(1);
    const worker = h.workers[0] as EventEmitter;
    const job = { id: 'job-1', name: 'sync-integration', attemptsMade: 1, opts: { attempts: 3 } };

    worker.emit('failed', job, rejectedCredential);
    expect(h.capture).not.toHaveBeenCalled();

    // Any other failure of the same worker is still reported.
    worker.emit('failed', job, otherFailure);
    expect(h.capture).toHaveBeenCalledWith(otherFailure);
  });
});
