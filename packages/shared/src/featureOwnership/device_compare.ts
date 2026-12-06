import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'device_compare', scope: 'whole', enforced: false,
  apiRoutes: [], webPaths: ['/devices/compare'],
  webComponents: ['src/components/devices/DeviceCompare.tsx', 'src/components/devices/DeviceList.tsx'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
