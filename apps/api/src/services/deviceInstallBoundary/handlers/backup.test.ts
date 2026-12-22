const releaseProgress = vi.hoisted(() => vi.fn());
vi.mock('../../backupVerificationThrottle', () => ({ releaseVerificationProgress: releaseProgress }));
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { db } from '../../../db';
import { backupRecoveryHandler } from './backup';

vi.mock('../../../db', () => ({ db: { execute: vi.fn().mockResolvedValue([]) } }));

it('clears the writer phase when a device reinstall cancels a running backup', async () => {
  vi.mocked(db.execute).mockImplementation((async (query: import('drizzle-orm').SQL) =>
    new PgDialect().sqlToQuery(query).sql.includes('UPDATE backup_verifications') ? [{ commandId: 'command' }] : []) as any);
  await backupRecoveryHandler.run({
    deviceId: '2c9e6679-7425-40de-944b-e07fc1f90ae7', orgId: '3d0f7780-8536-41ef-a55c-f18fd2fa1bf8',
    ownershipEpoch: 1, previousIncarnation: 1, newIncarnation: 2, at: new Date(), actorUserId: null,
  });
  expect(releaseProgress).toHaveBeenCalledWith('command');
  const dialect = new PgDialect();
  const updates = vi.mocked(db.execute).mock.calls.map(([query]) => dialect.sqlToQuery(query as import('drizzle-orm').SQL).sql);
  expect(updates.find(statement => statement.includes("UPDATE backup_verifications"))).toContain("files_verified = 0");
  expect(updates.find(statement => statement.includes('UPDATE backup_jobs'))).toContain("- 'seedPhase'");
});
