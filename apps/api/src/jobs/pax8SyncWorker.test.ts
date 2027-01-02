import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sync: vi.fn(), rows: [] as unknown[], readError: null as Error | null }));
vi.mock('../db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => { if (h.readError) throw h.readError; return h.rows; } }) }) }) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/pax8SyncService', () => ({ syncPax8Integration: h.sync }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { processPax8SyncIntegration } from './pax8SyncWorker';

beforeEach(() => { vi.clearAllMocks(); h.rows = []; h.readError = null; });

describe('a Pax8 sync job', () => {
  it('ends without an error when Pax8 was disconnected: nothing to try again, no alert', async () => {
    h.sync.mockRejectedValueOnce(new Error('Pax8 integration is inactive'));
    h.rows = [{ isActive: false }];
    await expect(processPax8SyncIntegration('integration-1')).resolves.toEqual({ skipped: 'not_connected' });
  });

  it('still fails, and is tried again, while Pax8 is connected', async () => {
    const error = new Error('Pax8 is down');
    h.sync.mockRejectedValueOnce(error);
    h.rows = [{ isActive: true }];
    await expect(processPax8SyncIntegration('integration-1')).rejects.toBe(error);
  });

  it('keeps the error of the sync when the connection cannot be read', async () => {
    const error = new Error('Pax8 is down');
    h.sync.mockRejectedValueOnce(error);
    h.readError = new Error('database is down');
    await expect(processPax8SyncIntegration('integration-1')).rejects.toBe(error);
  });

  it('returns the result of a sync that worked', async () => {
    h.sync.mockResolvedValueOnce({ companies: 1 });
    await expect(processPax8SyncIntegration('integration-1')).resolves.toEqual({ companies: 1 });
  });
});
