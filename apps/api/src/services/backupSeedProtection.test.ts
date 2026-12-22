import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { isPrivateCheckpoint, protectedBackupTime, protectedBaseQuery } from './backupSeedProtection';

import { readableIndexCondition } from './backupRestoreIntegrity';

const dialect = new PgDialect();

it('applies the private checkpoint predicate inside the file index read', () => {
  const predicate = dialect.sqlToQuery(isPrivateCheckpoint());
  expect(dialect.sqlToQuery(readableIndexCondition()).sql).toContain(`not ${predicate.sql}`);
});

it('only overrides the normal date for open owners, independent of retention and indexing', () => {
  const {sql} = dialect.sqlToQuery(protectedBackupTime('devices'));
  expect(sql).toContain('series.closed_at is null');
  expect(sql).not.toMatch(/file_index|close_reason|for share/i);
  expect(sql).toContain("proof.status = 'verified'");
  expect(sql).toContain('max(successor.timestamp)');
  expect(sql).toContain('successor.seed_dropped_at is null');
});

it('only waives the missing index after seven days, never the newer capture or verification', () => {
  const {sql} = dialect.sqlToQuery(protectedBaseQuery({snapshotId: 'snapshot'}));
  expect(sql).toContain('successor.timestamp > base.timestamp');
  expect(sql).toContain("interval '7 days'");
  expect(sql).toContain("series.close_reason = 'policy_changed'");
  expect(sql).toContain('series.closed_at is not null');
  expect(sql).toContain("series.close_reason is distinct from 'layout_changed'");
  expect(sql).toContain("series.close_reason is distinct from 'selection_changed'");
  expect(sql).toContain('replacement.completed_at >= series.created_at');
  expect(sql).toContain('successor.storage_identity = series.storage_identity');
});

it.each(['devices', 'backup_jobs', {orgId: 'org', deviceId: 'device'}] as const)(
  'looks up origin jobs only through this device’s series (%j)', scope => {
    const {sql} = dialect.sqlToQuery(protectedBackupTime(scope));
    expect(sql).toMatch(/from backup_seed_series history\s+cross join lateral/i);
    expect(sql).toContain('pin.seed_series_id = history.id');
    expect(sql).toContain('history.device_id =');
    expect(sql).toContain('history.org_id =');
  });

it('checks the current profile before counting another mode and follows bucket changes', () => {
  const {sql} = dialect.sqlToQuery(protectedBackupTime('devices'));
  expect(sql).toContain('backup_profiles');
  expect(sql).toContain('feature_policy_id');
  expect(sql).toContain('is_default');
  expect(sql).toContain('is_active');
  expect(sql).toContain("destination.provider = 's3'");
  expect(sql).toContain('replacement.storage_identity = successor.storage_identity');
  expect(sql).toContain('proof.storage_identity = successor.storage_identity');
});

it('treats a legacy file seed as the file selection when moving to a profile', () => {
  const {sql} = dialect.sqlToQuery(protectedBackupTime('devices'));
  expect(sql).toContain("replacement.backup_mode = coalesce(modes.backup_mode, 'file')");
});

it('limits the first-backup grace period to first backups', async () => {
  const {sql} = await import('drizzle-orm');
  const {openSeedSql} = await import('./backupHealthReadModel');
  const {laterSeriesSql} = await import('./backupSeedBlock');
  const query = dialect.sqlToQuery(openSeedSql(sql`devices.org_id`, sql`devices.id`, new Date()));
  expect(query.sql).toContain('not ' + dialect.sqlToQuery(laterSeriesSql()).sql);
});
