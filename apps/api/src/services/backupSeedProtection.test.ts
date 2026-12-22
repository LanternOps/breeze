import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { isPrivateCheckpoint, protectedBackupTime, protectedBaseQuery } from './backupSeedProtection';

import { readableIndexCondition } from './backupRestoreIntegrity';

const dialect = new PgDialect();

it('applies the private checkpoint predicate inside the file index read', () => {
  const predicate = dialect.sqlToQuery(isPrivateCheckpoint());
  expect(dialect.sqlToQuery(readableIndexCondition()).sql).toContain(`not ${predicate.sql}`);
});

it('keeps reporting independent of retention, indexing and series state', () => {
  const {sql} = dialect.sqlToQuery(protectedBackupTime('devices'));
  expect(sql).not.toMatch(/file_index|closed_at|close_reason|for share/i);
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
  expect(sql).toContain('replacement.completed_at >= series.created_at');
  expect(sql).toContain('successor.storage_identity = series.storage_identity');
});
