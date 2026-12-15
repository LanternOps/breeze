import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as backup from './backup';
import { devices } from './devices';
import { backupSlaConfigs, backupSlaEvents } from './sla';
import { CORE_TENANT_EXPORT_POLICY as policy } from '../../services/tenantExportPolicyRegistry';

describe('progressive seed schema', () => {
  it('avoids scanning jobs and snapshots while holding the column locks', () => {
    const file = new URL('../../../migrations/2027-02-19-100000-backup-seed-series.sql', import.meta.url);
    const sql = readFileSync(file, 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
    const blockingIndex = /CREATE (?:UNIQUE )?INDEX (?!CONCURRENTLY )[^;]*? ON (?:ONLY )?(?:public\.)?backup_(?:jobs|snapshots)\b/gi;
    expect.soft(sql.match(blockingIndex)).toBeNull();

    const statements = sql.split(';');
    for (const [table, constraint, kind] of [
      ['backup_jobs', 'backup_jobs_seed_slice_kind_chk', 'CHECK'],
      ['backup_snapshots', 'backup_snapshots_coverage_kind_chk', 'CHECK'],
      ['backup_jobs', 'backup_jobs_seed_series_org_fk', 'FOREIGN KEY'],
      ['backup_snapshots', 'backup_snapshots_seed_series_org_fk', 'FOREIGN KEY'],
    ]) {
      const prefix = `ALTER TABLE public.${table} ADD CONSTRAINT ${constraint} ${kind}`;
      expect.soft(statements.find(s => s.includes(prefix)), constraint).toMatch(/ NOT VALID$/i);
    }
    expect(sql).not.toMatch(/VALIDATE CONSTRAINT/i);
  });

  it('keeps checkpointed separate from ordinary job outcomes', () => {
    expect(backup.backupStatusEnum.enumValues).toContain('checkpointed');
    expect(backup.SEED_CHECKPOINT_JOB_STATUSES).toEqual(['checkpointed']);
    for (const statuses of [
      backup.IN_FLIGHT_BACKUP_JOB_STATUSES,
      backup.RESTORABLE_BACKUP_JOB_STATUSES,
      backup.DEGRADED_BACKUP_JOB_STATUSES,
    ]) expect(statuses).not.toContain('checkpointed');
  });

  it('exposes the snapshot composite key and all four tenant-scoped pointers', () => {
    const snapshots = getTableConfig(backup.backupSnapshots);
    const key = snapshots.indexes.find(i => i.config.name === 'backup_snapshots_id_org_uq');
    expect(key?.config.unique).toBe(true);
    expect(key?.config.columns).toMatchObject([{ name: 'id' }, { name: 'org_id' }]);
    const series = backup.backupSeedSeries;
    for (const [from, pointer, to] of [
      [series, 'base_snapshot_db_id', backup.backupSnapshots],
      [series, 'pending_snapshot_db_id', backup.backupSnapshots],
      [backup.backupSnapshots, 'seed_series_id', series],
      [backup.backupJobs, 'seed_series_id', series],
    ] as const) {
      const fk = getTableConfig(from).foreignKeys.find(f => f.reference().columns[0]?.name === pointer);
      expect(fk?.onDelete).toBe('set null');
      expect(fk?.reference().foreignTable).toBe(to);
      expect(fk?.reference().columns.map(c => c.name)).toEqual([pointer, 'org_id']);
      expect(fk?.reference().foreignColumns.map(c => c.name)).toEqual(['id', 'org_id']);
    }
  });

  it('starts with no reported capability and no notification hold', () => {
    expect(devices.backupManifestProtocolVersion).toMatchObject({ notNull: false, hasDefault: false });
    expect(devices.backupSeedProtocolVersion).toMatchObject({ notNull: false, hasDefault: false });
    expect(backupSlaConfigs.seedOverdueGraceDays).toMatchObject({ notNull: true, default: 30 });
    expect(backupSlaEvents.notificationHeld).toMatchObject({ notNull: true, default: false });
  });

  it('exports series state and scalar stamps but excludes the open result container', () => {
    expect(policy.backup_seed_series).toBeDefined();
    for (const c of getTableConfig(backup.backupSeedSeries).columns) {
      expect(policy.backup_seed_series!.columns[c.name]?.decision, c.name).toBe('include');
    }
    for (const table of [backup.backupJobs, backup.backupSnapshots, devices, backupSlaConfigs, backupSlaEvents]) {
      const { name, columns } = getTableConfig(table);
      for (const c of columns.filter(c => /^(seed_|backup_seed_|coverage_kind|capture_|cutoff_at|notification_held)/.test(c.name))) {
        expect(policy[name]!.columns[c.name]?.decision, c.name).toBe(c.name === 'seed_result' ? 'exclude' : 'include');
      }
    }
  });
});
