import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'backup_client_encryption', scope: 'sub', enforced: false,
  apiRoutes: ['/api/v1/backup/encryption'],
  // A tab of /backup (#encryption), not a page of its own.
  webPaths: [],
  webComponents: [
    'src/components/backup/EncryptionKeyList.tsx',
    'src/components/backup/BackupDashboard.tsx',
  ],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
