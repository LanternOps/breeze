import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'c2c_backup', scope: 'whole', enforced: false,
  // Covers every /c2c route, including the public Microsoft 365 consent callback.
  apiRoutes: ['/api/v1/c2c'],
  webPaths: ['/c2c'],
  webComponents: [
    'src/components/c2c/C2CDashboard.tsx',
    'src/components/c2c/C2CConnectionWizard.tsx',
    'src/components/c2c/C2CRestoreDialog.tsx',
  ],
  aiTools: [
    'query_c2c_connections',
    'query_c2c_jobs',
    'search_c2c_items',
    'trigger_c2c_sync',
    'restore_c2c_items',
    'manage_c2c_configs',
  ],
  aiToolPattern: /(^|_)c2c(_|$)/,
  // c2cBackupWorker is not declared: its one processor also finishes jobs queued before the
  // feature was hidden (a skipped job would stay pending and block later syncs of that
  // configuration). The scheduler tick (processCheckSchedules) and the shared producer
  // (createC2cSyncJobIfIdle) check the feature instead; c2cBackupWorker.test.ts pins both.
  workers: [],
  eventSubscribers: [],
  promptPhrases: ['cloud-to-cloud backup'],
};
