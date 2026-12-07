import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'remote_multi_monitor', scope: 'sub', enforced: true,
  apiRoutes: [], webPaths: [], webComponents: [], aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
