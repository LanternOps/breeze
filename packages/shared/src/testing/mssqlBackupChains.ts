import type { MssqlBackupChainsAnswer } from '../types/mssqlBackupChains';

/**
 * A real answer of `GET /backup/mssql/chains`. The route's test
 * (`apps/api/src/routes/backup/mssql.test.ts`) builds it from stored rows and
 * compares the answer with this value; the test of the SQL Server backup tab
 * renders this value. So neither side can change the shape alone.
 */
export const MSSQL_BACKUP_CHAINS_ANSWER: MssqlBackupChainsAnswer = {
  snapshotsPerChain: 10,
  data: [
    {
      id: '10000000-0000-4000-8000-000000000002',
      orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      deviceId: '20000000-0000-4000-8000-000000000002',
      deviceName: 'sql-02',
      configId: '30000000-0000-4000-8000-000000000001',
      chainType: 'mssql',
      targetName: 'Orders',
      targetId: 'SQLEXPRESS',
      database: 'Orders',
      instance: 'SQLEXPRESS',
      isActive: false,
      health: 'broken',
      continuity: 'missing_full_backup',
      lastBackupAt: '2026-03-31T04:00:00.000Z',
      lastBackupType: 'differential',
      lastFullBackupAt: null,
      fullSnapshotId: null,
      snapshots: [],
      chainMetadata: {
        health: 'broken',
        continuity: 'missing_full_backup',
        instance: 'SQLEXPRESS',
        database: 'Orders',
        lastBackupAt: '2026-03-31T04:00:00.000Z',
        lastBackupType: 'differential',
      },
      createdAt: '2026-03-31T04:00:00.000Z',
      updatedAt: '2026-03-31T04:00:00.000Z',
    },
    {
      id: '10000000-0000-4000-8000-000000000001',
      orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      deviceId: '20000000-0000-4000-8000-000000000001',
      deviceName: 'Accounts server',
      configId: '30000000-0000-4000-8000-000000000001',
      chainType: 'mssql',
      targetName: 'AppDb',
      targetId: 'MSSQLSERVER',
      database: 'AppDb',
      instance: 'MSSQLSERVER',
      isActive: true,
      health: 'active',
      continuity: 'ok',
      lastBackupAt: '2026-03-31T02:00:00.000Z',
      lastBackupType: 'differential',
      lastFullBackupAt: '2026-03-30T01:00:00.000Z',
      fullSnapshotId: '40000000-0000-4000-8000-000000000001',
      snapshots: [
        {
          id: '40000000-0000-4000-8000-000000000002',
          type: 'differential',
          timestamp: '2026-03-31T02:00:00.000Z',
          sizeBytes: 1024,
        },
        {
          id: '40000000-0000-4000-8000-000000000001',
          type: 'full',
          timestamp: '2026-03-30T01:00:00.000Z',
          sizeBytes: 5 * 1024 * 1024,
        },
      ],
      chainMetadata: {
        health: 'active',
        continuity: 'ok',
        instance: 'MSSQLSERVER',
        database: 'AppDb',
        lastBackupAt: '2026-03-31T02:00:00.000Z',
        lastBackupType: 'differential',
      },
      createdAt: '2026-03-30T01:00:00.000Z',
      updatedAt: '2026-03-31T02:00:00.000Z',
    },
  ],
};
