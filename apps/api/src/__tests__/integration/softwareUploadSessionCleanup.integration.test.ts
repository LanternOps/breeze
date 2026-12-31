/**
 * The upload session cleanup job on real Postgres as `breeze_app`. BullMQ is
 * stubbed so the test can call the job's processor directly; the reap, its
 * system-scope transaction and the temp file removal are real.
 *
 * Pins: a stale session the reap deleted stays deleted even when the orphan
 * sweep that follows cannot read the upload directory.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const { capturedProcessor, opendirMock } = vi.hoisted(() => ({
  capturedProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
  opendirMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn();
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn();
    close = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      capturedProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getBullMQConnection: () => ({}),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  opendirMock.mockImplementation(actual.opendir as never);
  return { ...actual, opendir: opendirMock };
});

import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { softwareCatalog, softwareUploadSessions } from '../../db/schema';
import {
  createSoftwareUploadSessionCleanupWorker,
  __testOnly,
} from '../../jobs/softwareUploadSessionCleanup';

const runDb = it.runIf(!!process.env.DATABASE_URL && !!process.env.DATABASE_URL_APP);

describe('upload session cleanup job (breeze_app)', () => {
  runDb('a stale session stays deleted when the upload directory cannot be read', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const database = getTestDb();
    const [catalog] = await database.insert(softwareCatalog).values({
      orgId: env.organization.id,
      name: 'Synthetic Installer',
      vendor: 'Example Vendor',
      category: 'utility',
    }).returning();
    if (!catalog) throw new Error('failed to seed the catalog row');

    const dir = mkdtempSync(join(tmpdir(), 'upload-cleanup-itest-'));
    const id = randomUUID();
    const tempPath = join(dir, `session-${id}.part`);
    writeFileSync(tempPath, 'partial bytes');
    const longAgo = new Date(Date.now() - 48 * 3_600_000);
    await database.insert(softwareUploadSessions).values({
      id,
      orgId: env.organization.id,
      catalogId: catalog.id,
      fileName: 'installer.msi',
      fileSize: 1024,
      chunkSize: 256 * 1024,
      bytesReceived: 13,
      status: 'active',
      tempPath,
      ownerInstanceId: randomUUID(),
      versionMetadata: { version: '1.0.0' },
      createdBy: env.user.id,
      createdAt: longAgo,
      lastActivityAt: longAgo,
    });

    opendirMock.mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    createSoftwareUploadSessionCleanupWorker();
    try {
      const outcome = await capturedProcessor.current!({ name: __testOnly.JOB_NAME })
        .then((value) => ({ value }), (error: unknown) => ({ error }));

      const remaining = await database.select({ id: softwareUploadSessions.id })
        .from(softwareUploadSessions)
        .where(eq(softwareUploadSessions.id, id));
      expect(remaining).toEqual([]);
      expect(existsSync(tempPath)).toBe(false);
      expect(outcome).toMatchObject({ value: { deletedCount: 1, orphanFilesRemoved: 0 } });
      expect(opendirMock).toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
