import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { isPrivateCheckpoint, laterCheckpointSql, protectedBaseQuery, selectionRestorePointAt, unpromotedPartSql } from './backupSeedProtection';

import { readableIndexCondition } from './backupRestoreIntegrity';

const dialect = new PgDialect();

it('applies the private checkpoint predicate inside the file index read', () => {
  const predicate = dialect.sqlToQuery(isPrivateCheckpoint());
  expect(dialect.sqlToQuery(readableIndexCondition()).sql).toContain(`not ${predicate.sql}`);
});

it('collects the original later series without looking up each job separately', () => {
  const {sql} = dialect.sqlToQuery(laterCheckpointSql());
  expect(sql).toMatch(/seed_series_id\s+in\s*\(select pin.seed_series_id/i);
  expect(sql).toContain('pin.base_snapshot_id is not null');
  expect(sql).not.toContain('protectedSeriesId');
});

it('keeps a failed final check visible in history', () => {
  const query = dialect.sqlToQuery(unpromotedPartSql());
  expect(query.sql).toContain('"backup_jobs".status in');
  expect(query.params).toEqual(['completed', 'completed_with_errors', 'partial']);
});

it('excludes parts, dropped bases and failed checks from the restore date', async () => {
  const {sql} = await import('drizzle-orm');
  const query = dialect.sqlToQuery(selectionRestorePointAt(sql`true`)).sql;
  expect(query).toContain("base.coverage_kind is distinct from 'seed_checkpoint'");
  expect(query).toContain('base.seed_dropped_at is null');
  expect(query).toContain("base.integrity_status <> 'attestation_failed'");
  expect(query).toContain("proof.status = 'verified'");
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

it('limits the first-backup grace period to first backups', async () => {
  const {sql} = await import('drizzle-orm');
  const {openSeedSql} = await import('./backupHealthReadModel');
  const query = dialect.sqlToQuery(openSeedSql(sql`devices.org_id`, sql`devices.id`, new Date()));
  expect(query.sql).toMatch(/and not .*?\(\(/i);
  expect(query.sql).toContain('protectedSeriesId');
  expect(query.sql).not.toContain('pin.device_id = backup_seed_series.device_id');
});
