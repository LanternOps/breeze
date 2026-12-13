import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'device_list_v2', scope: 'sub', enforced: true,
  apiRoutes: [], webPaths: [],
  webComponents: ['src/components/devices/DevicesPage.tsx'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
