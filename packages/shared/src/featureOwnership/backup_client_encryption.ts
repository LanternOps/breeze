import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'backup_client_encryption', scope: 'sub', enforced: false,
  apiRoutes: [], webPaths: [], webComponents: [], aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
