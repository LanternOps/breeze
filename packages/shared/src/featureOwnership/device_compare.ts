import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'device_compare', scope: 'whole', enforced: true,
  apiRoutes: [], webPaths: ['/devices/compare'],
  webComponents: ['src/components/devices/DeviceCompare.tsx'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
