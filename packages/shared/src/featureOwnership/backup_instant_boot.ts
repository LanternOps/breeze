import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'backup_instant_boot', scope: 'sub', enforced: false,
  // POST /backup/restore/instant-boot and GET /backup/restore/instant-boot/active. DR dispatch
  // refuses the vm_instant_boot step while this feature is hidden.
  apiRoutes: ['/api/v1/backup/restore/instant-boot'],
  webPaths: [],
  webComponents: [
    'src/components/backup/VMRestoreWizard.tsx',
    'src/components/backup/InstantBootStatus.tsx',
    'src/components/backup/BackupDashboard.tsx',
  ],
  aiTools: ['instant_boot_vm'],
  aiToolPattern: /instant_boot/,
  workers: [], eventSubscribers: [], promptPhrases: [],
};
