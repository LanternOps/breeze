const releaseProgress = vi.hoisted(() => vi.fn());
vi.mock('./backupVerificationThrottle', () => ({ releaseVerificationProgress: releaseProgress }));
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { reconcileBackupStartup } from './backupStartup';
import { backupJobs, backupVerifications, deviceCommands, restoreJobs } from '../db/schema';

const active = '00000000-0000-4000-8000-000000000001';
const device = '00000000-0000-4000-8000-000000000002';
const lost = '00000000-0000-4000-8000-000000000003';
function fixture() {
  const tx = {
    update: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    returning: async () => [{id: lost, type: 'backup_restore'}, {id: device, type: 'backup_verify'}],
  };
  const caller = {deviceId: device, agentId: 'agent', installIncarnation: 1};
  return {tx, run: (value?: string) => reconcileBackupStartup(
    tx as unknown as Parameters<typeof reconcileBackupStartup>[0], caller, value, new Date(),
  )};
}

it.each([undefined, '', 'null', 'bad', '["bad"]'])('ignores absent or invalid startup report %s', async value => {
  const {tx, run} = fixture();
  await run(value);
  expect(tx.update).not.toHaveBeenCalled();
});

it.each(['[]', JSON.stringify([active])])('settles only this device’s interrupted work %s', async value => {
  const {tx, run} = fixture();
  await run(value);
  for (const table of [deviceCommands, restoreJobs, backupVerifications, backupJobs]) {
    const index = tx.update.mock.calls.findIndex(([t]) => t === table);
    expect(index).toBeGreaterThanOrEqual(0);
    const query = new PgDialect().sqlToQuery(tx.where.mock.calls[index]![0]);
    expect(query.params).toContain(device);
    expect(query.sql).toContain('"device_id"');
    expect(query.sql).toContain('"status"');
    if (table === backupJobs || table === deviceCommands) {
      if (value !== '[]') expect(query.params).toContain(active);
      expect(tx.set.mock.calls[index]![0]).not.toHaveProperty('publishLeaseExpiresAt');
    }
  }
});

it('protects runs whose queue command has a different id and remains live', async () => {
  const {tx, run} = fixture();
  await run(JSON.stringify([active]));
  const index = tx.update.mock.calls.findIndex(([table]) => table === backupJobs);
  const query = new PgDialect().sqlToQuery(tx.where.mock.calls[index]![0]);
  expect(query.sql).toContain('device_commands');
  expect(query.sql).toContain('backupJobId');
  expect(query.sql).toContain('jobId');
});

it('appends the terminal reason and records a restart while clearing a writer wait', async () => {
  const {tx, run} = fixture();
  await run('[]');
  const patch = tx.set.mock.calls[tx.update.mock.calls.findIndex(([t]) => t === backupJobs)]![0];
  const dialect = new PgDialect();
  expect(dialect.sqlToQuery(patch.errorLog).sql).toContain('concat_ws(chr(10), "backup_jobs"."error_log",');
  const result = dialect.sqlToQuery(patch.seedResult).sql;
  expect(result).toContain("'agentRestarted', true");
  expect(result).toContain("- 'seedPhase'");
});

it('offers a rerun after restart when a stamped first run has not opened a series', async () => {
  const {tx, run} = fixture();
  await run('[]');
  const patch = tx.set.mock.calls[tx.update.mock.calls.findIndex(([t]) => t === backupJobs)]![0];
  const message = new PgDialect().sqlToQuery(patch.errorLog).sql.replace(/\s+/g, ' ');
  expect(message).toContain('case when "backup_jobs"."seed_ordinal" is null or "backup_jobs"."seed_series_id" is null '
    + "then ' Run the backup again or wait for the next scheduled run.' "
    + "else ' The next eligible run resumes from the last available checkpoint.' end");
});

it('distinguishes interrupted verification from a timeout', async () => {
  const {tx, run} = fixture();
  await run('[]');
  const patch = tx.set.mock.calls[tx.update.mock.calls.findIndex(([t]) => t === backupVerifications)]![0];
  expect(releaseProgress).toHaveBeenCalledWith(device);
  expect(patch).toMatchObject({ filesVerified: 0 });
  expect(new PgDialect().sqlToQuery(patch.details).params).toContainEqual(expect.stringContaining('"reasonCode":"agent_restarted"'));
});

vi.mock('../db', () => ({runAfterDbContextCommit: vi.fn()}));
vi.mock('./connectionHealth/nudge', () => ({nudgeConnectionHealth: vi.fn()}));

it('requests one health refresh after commit only for changed backup jobs', async () => {
  const {runAfterDbContextCommit} = await import('../db');
  const {nudgeConnectionHealth} = await import('./connectionHealth/nudge');
  vi.mocked(runAfterDbContextCommit).mockClear();
  const {tx, run} = fixture();
  tx.returning = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  await run('[]');
  expect(runAfterDbContextCommit).not.toHaveBeenCalled();
  await fixture().run('[]');
  expect(runAfterDbContextCommit).toHaveBeenCalledOnce();
  await vi.mocked(runAfterDbContextCommit).mock.calls[0]![1]();
  expect(nudgeConnectionHealth).toHaveBeenCalledWith('backup_destination');
});
