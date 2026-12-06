import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'backup_vm_restore_new', scope: 'sub', enforced: false,
  // The Hyper-V engine of "Restore as VM". POST /backup/restore/as-vm and its estimate route
  // also serve the rebuild engine, so no route is owned: the handler refuses engine "hyperv"
  // while this feature is hidden, and DR dispatch refuses the vm_restore_from_backup step.
  apiRoutes: [],
  webPaths: [],
  webComponents: ['src/components/backup/VMRestoreWizard.tsx'],
  aiTools: [],
  aiToolPattern: /(^|_)as_vm$|vm_restore/,
  aiToolExceptions: {
    restore_as_vm: 'Shared with the rebuild engine; the handler refuses engine "hyperv" while hidden.',
    get_vm_restore_estimate: 'Read-only estimate shared with the rebuild engine.',
  },
  workers: [], eventSubscribers: [], promptPhrases: [],
};
