import { beforeEach, describe, expect, it, vi } from 'vitest';

const queueAdd = vi.hoisted(() => vi.fn(async () => undefined));
const workerArgs = vi.hoisted(() => [] as unknown[][]);
vi.mock('bullmq', () => ({
  Queue: class { add = queueAdd; close = vi.fn(); },
  Worker: class { constructor(...args: unknown[]) { workerArgs.push(args); } on = vi.fn(); close = vi.fn(); },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../db', () => ({ db: {}, withSystemDbAccessContext: vi.fn() }));

const enqueuePublishedMock = vi.hoisted(() => vi.fn(async (_ids: string[]) => 1));
vi.mock('./backupSnapshotAttestationWorker', () => ({
  enqueueVerificationForPublishedSnapshots: enqueuePublishedMock,
}));

const eraseSealedMock = vi.hoisted(() => vi.fn(async (_now: Date) => 3));
vi.mock('../services/backupStorageCredentialHistory', () => ({ eraseExpiredSealedSettings: eraseSealedMock }));

import { __testOnly, initializeBackupWriteSessionJanitor, publishRunAt } from './backupWriteSessionJanitor';
import { RESERVATION_CLEANUP_EVERY_MS } from '../services/backupSnapshotIdReservations';

describe('backupWriteSessionJanitor default deps', () => {
  it('runs at the period attestation verification assumes when it predicts publication', () => {
    expect(__testOnly.RUN_EVERY_MS).toBe(RESERVATION_CLEANUP_EVERY_MS);
  });

  it('hands the snapshots it publishes to attestation verification', async () => {
    const { onPublished } = __testOnly.defaultDeps;
    expect(onPublished).toBeTypeOf('function');
    await onPublished!(['snap-db-1', 'snap-db-2']);
    expect(enqueuePublishedMock).toHaveBeenCalledWith(['snap-db-1', 'snap-db-2']);
  });

  it('erases the sealed settings of storage keys replaced more than 30 days ago', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    expect(await __testOnly.defaultDeps.eraseExpiredSealedSettings!(now)).toBe(3);
    expect(eraseSealedMock).toHaveBeenCalledWith(now);
  });
});

describe('publishing a sealed snapshot when its wait ends', () => {
  beforeEach(() => queueAdd.mockClear());

  it('runs just after sealed_until, and once for snapshots due within the same 10 seconds', () => {
    const at = (iso: string) => publishRunAt(new Date(iso)).toISOString();
    expect(at('2026-12-21T10:00:02.500Z')).toBe('2026-12-21T10:00:10.000Z');
    expect(at('2026-12-21T10:00:08.999Z')).toBe('2026-12-21T10:00:10.000Z');
    // Never at or before sealed_until itself: publishing requires it to have passed.
    expect(at('2026-12-21T10:00:09.500Z')).toBe('2026-12-21T10:00:20.000Z');
    expect(at('2026-12-21T10:00:10.000Z')).toBe('2026-12-21T10:00:20.000Z');
  });

  it('queues one delayed run per time', async () => {
    const now = new Date('2026-12-21T10:00:00Z');
    await __testOnly.defaultDeps.schedulePublish!(new Date('2026-12-21T10:02:00Z'), now);
    expect(queueAdd).toHaveBeenCalledWith('backup-write-session-publish', {}, expect.objectContaining({
      delay: 120_000,
      jobId: `backup-write-session-publish-${Date.parse('2026-12-21T10:02:00Z')}`,
      removeOnComplete: true,
      removeOnFail: true,
    }));
  });

  it('gives the delayed job the publish-only run and the repeating job the full run', async () => {
    const full = vi.spyOn(__testOnly.runs, 'full').mockResolvedValue({ failures: 0 } as never);
    const publishOnly = vi.spyOn(__testOnly.runs, 'publishOnly').mockResolvedValue({ failures: 0 } as never);
    workerArgs.length = 0;
    await initializeBackupWriteSessionJanitor();
    const process = workerArgs[0]![1] as (job: { name: string }) => Promise<unknown>;
    await process({ name: 'backup-write-session-publish' });
    expect([full.mock.calls.length, publishOnly.mock.calls.length]).toEqual([0, 1]);
    await process({ name: 'backup-write-session-janitor' });
    expect([full.mock.calls.length, publishOnly.mock.calls.length]).toEqual([1, 1]);
  });
});
